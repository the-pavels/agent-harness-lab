# The repo has three parts, each with its own make targets:
#
#   harness/harness.mk   the agent harness: its image and the sandbox it runs in
#   service/service.mk   the demo shop and the local cluster it runs on
#   lab/lab.mk           where the two meet: the investigator's identity, the
#                        fault scenarios, the evals and the topology page
#
# This file holds what they share and wires them together. The harness and the
# service know nothing about each other; only the lab, and the variables set
# here, name both.
#
# Every target talks to the cluster through project-local files only:
#   .kube/admin.yaml         the service and the eval runner: deploy, break, tear down
#   .kube/investigator.yaml  the agent: read-only ServiceAccount, namespace shop
# Nothing here reads or writes ~/.kube/config.
#
#   make check          type-check everything, run all tests and offline report checks (no cluster needed)
#   make report-checks  reproduce the swapped-field and checkout report checks offline
#   make demo           cluster + shop + investigator + topology page at http://127.0.0.1:8090
#   make sandbox        the harness's container network and egress proxy
#   make runner         lets the topology page set up scenarios and start investigations
#   make alerts         print the shop's alerts as they fire and resolve
#   make eval SCENARIO=01-service-selector
#   make suite MODEL=fake TRIALS=1

.DEFAULT_GOAL := check

K3S_VERSION := v1.36.4
CLUSTER     := harness
PAGE_PORT   := 8090

OS   := $(shell uname -s | tr '[:upper:]' '[:lower:]')
ARCH := $(shell uname -m | sed -e 's/x86_64/amd64/' -e 's/aarch64/arm64/')

KUBECTL                 := $(CURDIR)/bin/kubectl
ADMIN_KUBECONFIG        := $(CURDIR)/.kube/admin.yaml
INVESTIGATOR_KUBECONFIG := $(CURDIR)/.kube/investigator.yaml
SANDBOX_KUBECONFIG      := $(CURDIR)/.kube/investigator-sandbox.yaml

# Where the harness's sandbox meets this cluster (harness/harness.mk).
API_TARGET   := k3d-$(CLUSTER)-server-0:6443
CLUSTER_NET  := k3d-$(CLUSTER)
PROBE_SERVER := k3d-$(CLUSTER)-server-0
PROBE_AGENT  := k3d-$(CLUSTER)-agent-0

# Never fall back to the default kubeconfig.
export KUBECONFIG := $(ADMIN_KUBECONFIG)
export KUBECTL INVESTIGATOR_KUBECONFIG SANDBOX_KUBECONFIG

.PHONY: report-checks demo check boundaries

report-checks: node_modules
	node lab/report-checks/check-reports.ts

demo: cluster investigator app viz

# Node runs the .ts files directly; tsc only checks types.
node_modules: package.json package-lock.json
	npm ci
	touch node_modules

check: node_modules boundaries report-checks
	node_modules/.bin/tsc -p .
	node --test 'harness/tests/**/*.test.ts' 'service/tests/**/*.test.ts' 'lab/tests/**/*.test.ts'

# The rule that keeps the parts apart: harness/ and service/ import nothing
# from outside themselves. Only lab/ may import both.
boundaries:
	@! grep -rnE --include='*.ts' 'from "(\.\./)+(service|lab)/' harness || { echo "harness/ must not import from service/ or lab/"; exit 1; }
	@! grep -rnE --include='*.ts' 'from "(\.\./)+(harness|lab)/' service || { echo "service/ must not import from harness/ or lab/"; exit 1; }

include service/service.mk
include harness/harness.mk
include lab/lab.mk
