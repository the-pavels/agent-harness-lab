# Local k3s cluster (via k3d) for the investigator harness, the demo shop it
# investigates, and a page to break the shop and watch the harness investigate.
#
# Every target talks to the cluster through project-local files only:
#   .kube/admin.yaml         eval runner: apply scenarios, wait, tear down
#   .kube/investigator.yaml  the agent: read-only ServiceAccount, namespace shop
# Nothing here reads or writes ~/.kube/config.
#
#   make demo       cluster + shop + topology page at http://127.0.0.1:8090
#   make sandbox    the harness's container network and egress proxy
#   make runner     lets the page set up scenarios and start investigations
#   make check      type-check the harness and run its tests (no cluster needed)
#   make alerts     print the shop's alerts as they fire and resolve
#   make eval SCENARIO=01-service-selector MODEL=fake:01-service-selector
#   make suite MODEL=anthropic:claude-opus-5-5   every scenario, both harnesses, the results table

K3S_VERSION := v1.36.4
K3S_IMAGE   := rancher/k3s:$(K3S_VERSION)-k3s1
CLUSTER     := harness
API_PORT    := 6550
VIZ_PORT    := 8090

APP_SERVICES := frontend catalog cart checkout payments loadgen
APP_TAG      := 1.0
APP_IMAGES   := $(foreach s,$(APP_SERVICES),shop.test/$(s):$(APP_TAG))
REDIS_IMAGE  := redis:7.4-alpine
VIZ_IMAGE    := harness.test/viz:1.0

OS   := $(shell uname -s | tr '[:upper:]' '[:lower:]')
ARCH := $(shell uname -m | sed -e 's/x86_64/amd64/' -e 's/aarch64/arm64/')

KUBECTL                 := $(CURDIR)/bin/kubectl
ADMIN_KUBECONFIG        := $(CURDIR)/.kube/admin.yaml
INVESTIGATOR_KUBECONFIG := $(CURDIR)/.kube/investigator.yaml
SANDBOX_KUBECONFIG      := $(CURDIR)/.kube/investigator-sandbox.yaml

# The harness's sandbox: an internal Docker network whose only other member is
# the egress proxy (the API server, and the model gateway that holds the key).
SANDBOX_NET   := harness-sandbox
HARNESS_IMAGE := harness.test/harness:dev
EGRESS_IMAGE  := harness.test/egress:1.0
# Settings for the egress proxy, ANTHROPIC_API_KEY among them (see .env.example).
# Only the proxy container reads this file; nothing here loads it into make.
EGRESS_ENV_FILE ?= $(CURDIR)/.env
EGRESS_UPSTREAM ?=

# Never fall back to the default kubeconfig.
export KUBECONFIG := $(ADMIN_KUBECONFIG)
export KUBECTL
export INVESTIGATOR_KUBECONFIG
export SANDBOX_KUBECONFIG SANDBOX_NET HARNESS_IMAGE

.PHONY: demo cluster cluster-delete reset-shop break alerts verify-alerts runner investigator-kubeconfig verify-cluster images app viz check eval suite report regrade sandbox sandbox-images sandbox-delete verify-sandbox verify-model-path

demo: cluster app viz

# kubectl pinned to the cluster version, so describe/events output matches
# what the article shows.
$(KUBECTL):
	mkdir -p bin
	curl -fsSL -o $@.tmp https://dl.k8s.io/release/$(K3S_VERSION)/bin/$(OS)/$(ARCH)/kubectl
	echo "$$(curl -fsSL https://dl.k8s.io/release/$(K3S_VERSION)/bin/$(OS)/$(ARCH)/kubectl.sha256)  $@.tmp" | shasum -a 256 -c -
	chmod +x $@.tmp
	mv $@.tmp $@

cluster: $(KUBECTL)
	k3d cluster create $(CLUSTER) \
	  --image $(K3S_IMAGE) \
	  --agents 2 \
	  --api-port 127.0.0.1:$(API_PORT) \
	  --port "127.0.0.1:$(VIZ_PORT):30090@loadbalancer" \
	  --k3s-arg "--disable=traefik@server:0" \
	  --k3s-arg "--disable=servicelb@server:0" \
	  --kubeconfig-update-default=false \
	  --kubeconfig-switch-context=false
	mkdir -p .kube
	umask 077 && k3d kubeconfig get $(CLUSTER) > $(ADMIN_KUBECONFIG)
	$(KUBECTL) apply -f cluster/investigator.yaml
	$(MAKE) reset-shop investigator-kubeconfig

cluster-delete:
	k3d cluster delete $(CLUSTER)
	rm -f $(ADMIN_KUBECONFIG) $(INVESTIGATOR_KUBECONFIG)

# Fresh, empty shop namespace with the investigator's and viz's RoleBindings.
# Also clears the topology page's scenario label.
reset-shop:
	$(KUBECTL) delete namespace shop --ignore-not-found --wait=true
	$(KUBECTL) apply -f cluster/shop.yaml
	-@$(KUBECTL) -n viz delete configmap scenario --ignore-not-found >/dev/null 2>&1

# One fault scenario, from an empty namespace: apply the broken shop, bring
# the rest up, start traffic, wait until the fault is visible.
#   make break SCENARIO=04-red-herring
# The scenario's name and alert go to a ConfigMap in the viz namespace for the
# topology page. Never into shop: the investigator can read that namespace.
SCENARIO ?=
break: images
	@if [ -z "$(SCENARIO)" ] || [ ! -f scenarios/$(SCENARIO)/kustomization.yaml ]; then \
	  echo "usage: make break SCENARIO=<name>"; ls -d scenarios/*/ | xargs -n1 basename | sed 's/^/  /'; exit 1; fi
	$(MAKE) reset-shop
	$(KUBECTL) apply -k scenarios/$(SCENARIO)
	-@$(KUBECTL) -n viz create configmap scenario --dry-run=client -o yaml \
	  --from-literal=id=$(SCENARIO) \
	  --from-literal=title="$$(jq -r .title scenarios/$(SCENARIO)/expected.json)" \
	  --from-file=alert=scenarios/$(SCENARIO)/alert.txt | $(KUBECTL) apply -f - >/dev/null
	scenarios/$(SCENARIO)/wait.sh

# The simulator's alert rules (alerts/rules.ts) evaluated against the shop:
# symptoms only, with timings compressed to seconds. Prints each alert as a
# JSON line when it fires and when it resolves. Ctrl-C to stop.
alerts: node_modules $(KUBECTL)
	node alerts/watch.ts

# Every scenario's first alert must match its alert.txt exactly; 02 and 03,
# whose alerts are injected, must page nothing. Replaces what runs in the
# cluster and takes about 3 minutes per scenario. SCENARIO=<name> for one.
verify-alerts: node_modules $(KUBECTL)
	node alerts/verify.ts $(if $(SCENARIO),--scenario $(SCENARIO))

# Short-lived token; regenerate before every eval run so an expired token
# never shows up as agent failures.
investigator-kubeconfig:
	cluster/investigator-kubeconfig.sh $(INVESTIGATOR_KUBECONFIG)
	INVESTIGATOR_SERVER=https://egress:6443 INVESTIGATOR_TLS_SERVER_NAME=kubernetes \
	  cluster/investigator-kubeconfig.sh $(SANDBOX_KUBECONFIG)

verify-cluster: $(KUBECTL)
	cluster/verify.sh

# Lets the page run `make break`, `make reset-shop app` and `make eval` for you:
# pick a scenario and the harness investigates it once it is ready. Loopback
# only; leave it running in a terminal.
runner:
	node runner/runner.ts

# One image backs every shop service (the role comes from SERVICE); it is
# tagged once per service so each Deployment names its own image. Images are
# imported into the cluster, never pulled: the shop.test and harness.test
# registries do not exist, so a mistyped tag fails with ImagePullBackOff
# instead of pulling something from the internet.
images:
	docker build -q -t shop.test/app:$(APP_TAG) app
	for s in $(APP_SERVICES); do docker tag shop.test/app:$(APP_TAG) shop.test/$$s:$(APP_TAG); done
	docker build -q -t $(VIZ_IMAGE) viz
	docker pull -q $(REDIS_IMAGE)
	k3d image import -c $(CLUSTER) $(APP_IMAGES) $(VIZ_IMAGE) $(REDIS_IMAGE)

# The healthy shop. Traffic starts only once every workload is ready, so a
# fresh baseline has no startup errors in its logs.
app: images
	$(KUBECTL) apply -k app/k8s
	for d in frontend catalog cart checkout payments; do \
	  $(KUBECTL) -n shop rollout status deployment/$$d --timeout=180s || exit 1; \
	done
	$(KUBECTL) -n shop rollout status statefulset/redis --timeout=180s
	$(KUBECTL) apply -f app/traffic/loadgen.yaml
	$(KUBECTL) -n shop rollout status deployment/loadgen --timeout=60s

viz: images
	$(KUBECTL) apply -f viz/k8s/viz.yaml
	@# The tag never changes, so a new image alone doesn't replace the pod.
	@# Stamp the image's id on the pod template: the pod rolls only when it changed.
	$(KUBECTL) -n viz patch deployment viz --type merge \
	  -p "{\"spec\":{\"template\":{\"metadata\":{\"annotations\":{\"shop.test/image-id\":\"$$(docker image inspect -f '{{.Id}}' $(VIZ_IMAGE) | cut -c8-19)\"}}}}}"
	$(KUBECTL) -n viz rollout status deployment/viz --timeout=120s
	@echo "topology page: http://127.0.0.1:$(VIZ_PORT)"

# The harness (TypeScript). Node runs the .ts files directly; tsc only checks types.
node_modules: package.json package-lock.json
	npm ci
	touch node_modules

check: node_modules
	node_modules/.bin/tsc -p .
	node --test 'tests/**/*.test.ts'

# Set up a scenario, run the harness once, grade the run.
# Results go to runs/. EVAL_FLAGS=--no-setup reuses the cluster as it is.
# MODEL=anthropic:claude-opus-5-5 needs the key in .env and a fresh make sandbox.
VARIANT ?= full
MODEL   ?= fake:$(SCENARIO)
EFFORT  ?= medium
EVAL_FLAGS ?=
eval: node_modules $(KUBECTL) sandbox-images
	@[ -n "$(SCENARIO)" ] || { echo "usage: make eval SCENARIO=<name> [VARIANT=full|bare|full-no-<part>] [MODEL=fake:<script>|anthropic:claude-opus-5-5|anthropic:claude-haiku-5-5] [EFFORT=medium]"; exit 1; }
	node evals/run.ts --scenario $(SCENARIO) --variant $(VARIANT) --model $(MODEL) --effort $(EFFORT) $(EVAL_FLAGS)

# Every scenario, each variant in VARIANTS, TRIALS runs each, then the results
# table in runs/suite-<time>/report.md. Each scenario is set up once for all its
# runs. VARIANTS can also name full-no-<part> variants (harness/variants.ts).
#   make suite MODEL=anthropic:claude-opus-5-5 TRIALS=3
#   make suite MODEL=fake TRIALS=1      the hand solutions, no API calls
#   make suite MODEL=anthropic:claude-haiku-5-5 TRIALS=10 VARIANTS=full,full-no-gate
# make report DIR="runs/suite-<time> ..." prints the table again, over one or more folders.
# make regrade DIR="runs/suite-<time> ..." grades finished runs again with the current checks.
TRIALS ?= 3
VARIANTS ?= bare,full
suite: node_modules $(KUBECTL) sandbox-images
	@[ -n "$(MODEL)" ] && [ "$(MODEL)" != "fake:" ] || { echo "usage: make suite MODEL=anthropic:claude-opus-5-5|anthropic:claude-haiku-5-5|fake [TRIALS=3] [VARIANTS=bare,full] [EFFORT=medium]"; exit 1; }
	node evals/suite.ts --model $(MODEL) --trials $(TRIALS) --variants $(VARIANTS) --effort $(EFFORT)

report: node_modules
	@[ -n "$(DIR)" ] || { echo "usage: make report DIR=runs/suite-<time>"; exit 1; }
	@node evals/report.ts $(DIR)

regrade: node_modules
	@[ -n "$(DIR)" ] || { echo "usage: make regrade DIR=runs/suite-<time>"; exit 1; }
	@node evals/regrade.ts $(DIR)

# The harness runs in a container on an internal network with no route out.
# Its one neighbour, the egress proxy, forwards to the API server and runs the
# model gateway, which adds the API key from .env. Nothing else is reachable:
# not the host, not the page's NodePort, not the internet. Re-run after
# recreating the cluster or changing .env.
sandbox-images:
	docker build -q -t $(HARNESS_IMAGE) -f harness/Dockerfile .
	docker build -q -t $(EGRESS_IMAGE) sandbox

sandbox: sandbox-images investigator-kubeconfig
	docker network inspect $(SANDBOX_NET) >/dev/null 2>&1 || docker network create --internal $(SANDBOX_NET)
	docker rm -f harness-egress >/dev/null 2>&1 || true
	docker run -d --name harness-egress --restart unless-stopped \
	  --network $(SANDBOX_NET) --network-alias egress \
	  --read-only --cap-drop ALL --security-opt no-new-privileges \
	  $(if $(wildcard $(EGRESS_ENV_FILE)),--env-file $(EGRESS_ENV_FILE)) \
	  $(if $(EGRESS_UPSTREAM),-e UPSTREAM_URL=$(EGRESS_UPSTREAM)) \
	  $(EGRESS_IMAGE) >/dev/null
	docker network connect k3d-$(CLUSTER) harness-egress
	@sleep 1; [ "$$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' harness-egress)" = "true 0" ] || { docker logs harness-egress; echo "the egress proxy didn't start"; exit 1; }
	@docker logs harness-egress 2>&1 | grep ':8080' | sed 's/^/  /'
	@echo "sandbox ready: network $(SANDBOX_NET), egress proxy harness-egress"

sandbox-delete:
	-docker rm -f harness-egress
	-docker network rm $(SANDBOX_NET)

verify-sandbox: sandbox
	cluster/verify-sandbox.sh

# The whole model path without an API key: the harness in the sandbox calls the
# gateway, which adds a test key and forwards to a local stand-in for the
# Messages API (tests/mock-anthropic.ts) that answers with a scripted model and
# rejects what the real API would reject. Puts the real upstream back after.
verify-model-path: node_modules sandbox-images
	CLUSTER=$(CLUSTER) cluster/verify-model-path.sh
