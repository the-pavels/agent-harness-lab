# The service: a demo shop on a local k3s cluster (via k3d). Nothing here knows
# about the harness or the scenarios; the lab (lab/lab.mk) adds those.
# Included by the root Makefile, so paths are relative to the repo root.
#
#   make cluster        the k3d cluster and an empty shop namespace
#   make app            the healthy shop, with background traffic
#   make alerts         print the shop's alerts as they fire and resolve
#   make cluster-delete

K3S_IMAGE    := rancher/k3s:$(K3S_VERSION)-k3s1
API_PORT     := 6550
APP_SERVICES := frontend catalog cart checkout payments loadgen
APP_TAG      := 1.0
APP_IMAGES   := $(foreach s,$(APP_SERVICES),shop.test/$(s):$(APP_TAG))
REDIS_IMAGE  := redis:7.4-alpine

.PHONY: cluster cluster-delete shop-namespace shop-images app alerts

# kubectl pinned to the cluster version, so describe/events output matches
# what the examples show.
$(KUBECTL):
	mkdir -p bin
	curl -fsSL -o $@.tmp https://dl.k8s.io/release/$(K3S_VERSION)/bin/$(OS)/$(ARCH)/kubectl
	echo "$$(curl -fsSL https://dl.k8s.io/release/$(K3S_VERSION)/bin/$(OS)/$(ARCH)/kubectl.sha256)  $@.tmp" | shasum -a 256 -c -
	chmod +x $@.tmp
	mv $@.tmp $@

# The cluster also publishes PAGE_PORT on the host for the lab's topology page
# (NodePort 30090), since k3d can only map ports when it creates the cluster.
cluster: $(KUBECTL)
	k3d cluster create $(CLUSTER) \
	  --image $(K3S_IMAGE) \
	  --agents 2 \
	  --api-port 127.0.0.1:$(API_PORT) \
	  --port "127.0.0.1:$(PAGE_PORT):30090@loadbalancer" \
	  --k3s-arg "--disable=traefik@server:0" \
	  --k3s-arg "--disable=servicelb@server:0" \
	  --kubeconfig-update-default=false \
	  --kubeconfig-switch-context=false
	mkdir -p .kube
	umask 077 && k3d kubeconfig get $(CLUSTER) > $(ADMIN_KUBECONFIG)
	$(MAKE) shop-namespace

cluster-delete:
	k3d cluster delete $(CLUSTER)
	rm -f $(ADMIN_KUBECONFIG) $(INVESTIGATOR_KUBECONFIG) $(SANDBOX_KUBECONFIG)

# A fresh, empty shop namespace.
shop-namespace:
	$(KUBECTL) delete namespace shop --ignore-not-found --wait=true
	$(KUBECTL) apply -f service/app/namespace.yaml

# One image backs every shop service (the role comes from SERVICE); it is
# tagged once per service so each Deployment names its own image. Images are
# imported into the cluster, never pulled: the shop.test registry does not
# exist, so a mistyped tag fails with ImagePullBackOff instead of pulling
# something from the internet.
shop-images:
	docker build -q -t shop.test/app:$(APP_TAG) service/app
	for s in $(APP_SERVICES); do docker tag shop.test/app:$(APP_TAG) shop.test/$$s:$(APP_TAG); done
	docker pull -q $(REDIS_IMAGE)
	k3d image import -c $(CLUSTER) $(APP_IMAGES) $(REDIS_IMAGE)

# The healthy shop. Traffic starts only once every workload is ready, so a
# fresh baseline has no startup errors in its logs.
app: shop-images
	$(KUBECTL) apply -k service/app/k8s
	for d in frontend catalog cart checkout payments; do \
	  $(KUBECTL) -n shop rollout status deployment/$$d --timeout=180s || exit 1; \
	done
	$(KUBECTL) -n shop rollout status statefulset/redis --timeout=180s
	$(KUBECTL) apply -f service/app/traffic/loadgen.yaml
	$(KUBECTL) -n shop rollout status deployment/loadgen --timeout=60s

# The shop's alert rules (service/alerts/rules.ts) evaluated against the live
# shop: symptoms only, with timings compressed to seconds. Prints each alert
# as a JSON line when it fires and when it resolves. Ctrl-C to stop.
alerts: node_modules $(KUBECTL)
	node service/alerts/watch.ts
