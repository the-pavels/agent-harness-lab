# The harness: its container image and the sandbox it runs in. Nothing here
# names the shop or a scenario. What it needs from outside comes in through
# variables the root Makefile sets:
#
#   SANDBOX_KUBECONFIG  a read-only kubeconfig whose server is https://egress:6443
#   API_TARGET          host:port of the API server, as the egress proxy reaches it
#   CLUSTER_NET         the Docker network the API server is on
#   PROBE_SERVER, PROBE_AGENT  two node containers the sandbox must not reach
#
#   make sandbox          the internal network and the egress proxy
#   make verify-sandbox   prove that only the egress proxy is reachable from inside
#   make sandbox-delete
#
# The harness runs in a container on an internal network with no route out.
# Its one neighbour, the egress proxy, forwards to the API server and runs the
# model gateway, which adds the API key from .env. Nothing else is reachable:
# not the host, not the cluster's NodePorts, not the internet. Re-run after
# recreating the cluster or changing .env.

SANDBOX_NET   := harness-sandbox
HARNESS_IMAGE := harness.test/harness:dev
EGRESS_IMAGE  := harness.test/egress:1.0
# Settings for the egress proxy, ANTHROPIC_API_KEY among them (see .env.example).
# Only the proxy container reads this file; nothing here loads it into make.
EGRESS_ENV_FILE ?= $(CURDIR)/.env
EGRESS_UPSTREAM ?=

export SANDBOX_NET HARNESS_IMAGE

.PHONY: sandbox-images sandbox sandbox-delete verify-sandbox

# The harness image builds from the repo root with .dockerignore letting in
# package.json, the lockfile and harness/*.ts only (no tests, no sandbox).
sandbox-images:
	docker build -q -t $(HARNESS_IMAGE) -f harness/Dockerfile .
	docker build -q -t $(EGRESS_IMAGE) harness/sandbox

sandbox: sandbox-images
	docker network inspect $(SANDBOX_NET) >/dev/null 2>&1 || docker network create --internal $(SANDBOX_NET)
	docker rm -f harness-egress >/dev/null 2>&1 || true
	docker run -d --name harness-egress --restart unless-stopped \
	  --network $(SANDBOX_NET) --network-alias egress \
	  --read-only --cap-drop ALL --security-opt no-new-privileges \
	  -e API_TARGET=$(API_TARGET) \
	  $(if $(wildcard $(EGRESS_ENV_FILE)),--env-file $(EGRESS_ENV_FILE)) \
	  $(if $(EGRESS_UPSTREAM),-e UPSTREAM_URL=$(EGRESS_UPSTREAM)) \
	  $(EGRESS_IMAGE) >/dev/null
	docker network connect $(CLUSTER_NET) harness-egress
	@sleep 1; [ "$$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' harness-egress)" = "true 0" ] || { docker logs harness-egress; echo "the egress proxy didn't start"; exit 1; }
	@docker logs harness-egress 2>&1 | grep ':8080' | sed 's/^/  /'
	@echo "sandbox ready: network $(SANDBOX_NET), egress proxy harness-egress"

sandbox-delete:
	-docker rm -f harness-egress
	-docker network rm $(SANDBOX_NET)

verify-sandbox: sandbox
	PROBE_SERVER=$(PROBE_SERVER) PROBE_AGENT=$(PROBE_AGENT) harness/sandbox/verify.sh
