# Local k3s cluster (via k3d) for the investigator harness, the demo shop it
# investigates, and a topology page to watch the shop live.
#
# Every target talks to the cluster through project-local files only:
#   .kube/admin.yaml         eval runner: apply scenarios, wait, tear down
#   .kube/investigator.yaml  the agent: read-only ServiceAccount, namespace shop
# Nothing here reads or writes ~/.kube/config.
#
#   make demo       cluster + shop + topology page at http://127.0.0.1:8090
#   make check      type-check the harness and run its tests (no cluster needed)
#   make eval SCENARIO=01-bad-image MODEL=fake:01-bad-image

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

# Never fall back to the default kubeconfig.
export KUBECONFIG := $(ADMIN_KUBECONFIG)
export KUBECTL
export INVESTIGATOR_KUBECONFIG

.PHONY: demo cluster cluster-delete reset-shop break runner investigator-kubeconfig verify-cluster images app viz check eval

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
#   make break SCENARIO=02-missing-configmap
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

# Short-lived token; regenerate before every eval run so an expired token
# never shows up as agent failures.
investigator-kubeconfig:
	cluster/investigator-kubeconfig.sh $(INVESTIGATOR_KUBECONFIG)

verify-cluster: $(KUBECTL)
	cluster/verify.sh

# Lets the topology page's Scenarios menu run `make break` and
# `make reset-shop app` for you. Loopback only; leave it running in a terminal.
runner:
	python3 runner/runner.py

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
	$(KUBECTL) -n viz rollout status deployment/viz --timeout=120s
	@echo "topology page: http://127.0.0.1:$(VIZ_PORT)"

# The harness (TypeScript). Node runs the .ts files directly; tsc only checks types.
node_modules: package.json package-lock.json
	npm ci
	touch node_modules

check: node_modules
	node_modules/.bin/tsc -p .
	node --test 'tests/**/*.test.ts'

# Set up a scenario, run the harness TRIALS times, grade each run.
# Results go to runs/. EVAL_FLAGS=--no-setup reuses the cluster as it is.
VARIANT ?= A
MODEL   ?= fake:$(SCENARIO)
TRIALS  ?= 1
EVAL_FLAGS ?=
eval: node_modules $(KUBECTL)
	@[ -n "$(SCENARIO)" ] || { echo "usage: make eval SCENARIO=<name> [VARIANT=A] [MODEL=fake:<script>] [TRIALS=1]"; exit 1; }
	node evals/run.ts --scenario $(SCENARIO) --variant $(VARIANT) --model $(MODEL) --trials $(TRIALS) $(EVAL_FLAGS)
