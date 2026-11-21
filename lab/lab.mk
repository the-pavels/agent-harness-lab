# The lab: where the harness meets the service. It gives the investigator an
# identity on the cluster, breaks the shop in known ways (scenarios/), runs
# the harness against each break and grades the result (evals/), and serves a
# page to watch it all (page/). Included by the root Makefile, so paths are
# relative to the repo root.
#
#   make investigator   the investigator's ServiceAccount and read-only access
#   make break SCENARIO=04-red-herring
#   make eval SCENARIO=01-service-selector MODEL=fake:01-service-selector
#   make suite MODEL=anthropic:claude-haiku-5-5 TRIALS=5
#   make viz            the topology page at http://127.0.0.1:$(PAGE_PORT)
#   make runner         lets the page set up scenarios and start investigations

PAGE_IMAGE := harness.test/viz:1.0

.PHONY: investigator reset-shop investigator-kubeconfig verify-cluster break verify-alerts page-image viz runner eval suite report regrade verify-model-path

# The identity the agent runs as, and a kubeconfig for it.
investigator: $(KUBECTL)
	$(KUBECTL) apply -f lab/cluster/investigator.yaml
	$(MAKE) reset-shop investigator-kubeconfig

# Fresh, empty shop namespace with the investigator's and the page's
# RoleBindings. Also clears the topology page's scenario label.
reset-shop: shop-namespace
	$(KUBECTL) apply -f lab/cluster/access.yaml
	-@$(KUBECTL) -n viz delete configmap scenario --ignore-not-found >/dev/null 2>&1

# Short-lived token; regenerate before every eval run so an expired token
# never shows up as agent failures. Two copies: one for the host, one whose
# server is the egress proxy, for the harness's sandbox.
investigator-kubeconfig:
	lab/cluster/investigator-kubeconfig.sh $(INVESTIGATOR_KUBECONFIG)
	INVESTIGATOR_SERVER=https://egress:6443 INVESTIGATOR_TLS_SERVER_NAME=kubernetes \
	  lab/cluster/investigator-kubeconfig.sh $(SANDBOX_KUBECONFIG)

# The harness's sandbox needs the investigator's kubeconfig to exist.
sandbox: investigator-kubeconfig

verify-cluster: $(KUBECTL)
	lab/cluster/verify.sh

# One fault scenario, from an empty namespace: apply the broken shop, bring
# the rest up, start traffic, wait until the fault is visible.
#   make break SCENARIO=04-red-herring
# The scenario's name and alert go to a ConfigMap in the viz namespace for the
# topology page. Never into shop: the investigator can read that namespace.
SCENARIO ?=
break: shop-images
	@if [ -z "$(SCENARIO)" ] || [ ! -f lab/scenarios/$(SCENARIO)/kustomization.yaml ]; then \
	  echo "usage: make break SCENARIO=<name>"; ls -d lab/scenarios/*/ | xargs -n1 basename | sed 's/^/  /'; exit 1; fi
	$(MAKE) reset-shop
	$(KUBECTL) apply -k lab/scenarios/$(SCENARIO)
	-@$(KUBECTL) -n viz create configmap scenario --dry-run=client -o yaml \
	  --from-literal=id=$(SCENARIO) \
	  --from-literal=title="$$(jq -r .title lab/scenarios/$(SCENARIO)/expected.json)" \
	  --from-file=alert=lab/scenarios/$(SCENARIO)/alert.txt | $(KUBECTL) apply -f - >/dev/null
	lab/scenarios/$(SCENARIO)/wait.sh

# Every scenario's first alert must match its alert.txt exactly; 02 and 03,
# whose alerts are injected, must page nothing. Replaces what runs in the
# cluster and takes about 3 minutes per scenario. SCENARIO=<name> for one.
verify-alerts: node_modules $(KUBECTL)
	node lab/scenarios/verify-alerts.ts $(if $(SCENARIO),--scenario $(SCENARIO))

page-image:
	docker build -q -t $(PAGE_IMAGE) lab/page/viz
	k3d image import -c $(CLUSTER) $(PAGE_IMAGE)

viz: page-image
	$(KUBECTL) apply -f lab/page/viz/k8s/viz.yaml
	@# The tag never changes, so a new image alone doesn't replace the pod.
	@# Stamp the image's id on the pod template: the pod rolls only when it changed.
	$(KUBECTL) -n viz patch deployment viz --type merge \
	  -p "{\"spec\":{\"template\":{\"metadata\":{\"annotations\":{\"shop.test/image-id\":\"$$(docker image inspect -f '{{.Id}}' $(PAGE_IMAGE) | cut -c8-19)\"}}}}}"
	$(KUBECTL) -n viz rollout status deployment/viz --timeout=120s
	@echo "topology page: http://127.0.0.1:$(PAGE_PORT)"

# Lets the page run `make break`, `make reset-shop app` and `make eval` for you:
# pick a scenario and the harness investigates it once it is ready. Loopback
# only; leave it running in a terminal.
runner:
	node lab/page/runner/runner.ts

# Set up a scenario, run the harness once, grade the run.
# Results go to runs/. EVAL_FLAGS=--no-setup reuses the cluster as it is.
# MODEL=fake:<scenario> replays the scenario's hand solution (lab/scenarios/solutions.ts).
# MODEL=anthropic:claude-opus-5-5 needs the key in .env and a fresh make sandbox.
VARIANT ?= full
MODEL   ?= fake:$(SCENARIO)
EFFORT  ?= medium
EVAL_FLAGS ?=
eval: node_modules $(KUBECTL) sandbox-images
	@[ -n "$(SCENARIO)" ] || { echo "usage: make eval SCENARIO=<name> [VARIANT=full|bare|full-no-<part>] [MODEL=fake:<scenario>|anthropic:claude-opus-5-5|anthropic:claude-haiku-5-5] [EFFORT=medium]"; exit 1; }
	node lab/evals/run.ts --scenario $(SCENARIO) --variant $(VARIANT) --model $(MODEL) --effort $(EFFORT) $(EVAL_FLAGS)

# Every scenario (or SCENARIOS=a,b), each variant in VARIANTS, TRIALS runs each,
# then the results table in runs/suite-<time>/report.md. Each scenario is set
# up once for all its runs. VARIANTS can also name full-no-<part> variants
# (harness/variants.ts).
#   make suite MODEL=anthropic:claude-opus-5-5 TRIALS=3
#   make suite MODEL=fake TRIALS=1      the hand solutions, no API calls
#   make suite MODEL=anthropic:claude-haiku-5-5 TRIALS=10 VARIANTS=full,full-no-gate
# make report DIR="runs/suite-<time> ..." prints the table again, over one or more folders.
# make regrade DIR="runs/suite-<time> ..." grades finished runs again with the current checks.
TRIALS ?= 3
VARIANTS ?= bare,full
SCENARIOS ?=
suite: node_modules $(KUBECTL) sandbox-images
	@[ -n "$(MODEL)" ] && [ "$(MODEL)" != "fake:" ] || { echo "usage: make suite MODEL=anthropic:claude-opus-5-5|anthropic:claude-haiku-5-5|fake [TRIALS=3] [VARIANTS=bare,full] [SCENARIOS=a,b] [EFFORT=medium]"; exit 1; }
	node lab/evals/suite.ts --model $(MODEL) --trials $(TRIALS) --variants $(VARIANTS) --effort $(EFFORT) $(if $(SCENARIOS),--scenarios $(SCENARIOS))

report: node_modules
	@[ -n "$(DIR)" ] || { echo "usage: make report DIR=runs/suite-<time>"; exit 1; }
	@node lab/evals/report.ts $(DIR)

regrade: node_modules
	@[ -n "$(DIR)" ] || { echo "usage: make regrade DIR=runs/suite-<time>"; exit 1; }
	@node lab/evals/regrade.ts $(DIR)

# The whole model path without an API key: the harness in the sandbox calls the
# gateway, which adds a test key and forwards to a local stand-in for the
# Messages API (harness/tests/mock-anthropic.ts) that answers with a hand
# solution and rejects what the real API would reject. Puts the real upstream
# back after.
verify-model-path: node_modules sandbox-images
	CLUSTER=$(CLUSTER) lab/cluster/verify-model-path.sh
