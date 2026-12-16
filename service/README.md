# Demo shop

One [Node application](app/app.ts) runs as `frontend`, `catalog`, `cart`, `checkout`, `payments` or `loadgen` depending on `SERVICE`. Redis holds two counters for cart items and orders. Payments returns an approval with a synthetic ID.

The customer (`loadgen`) browses the home page every tick. Every fifth tick it adds an item to the cart and attempts checkout. Checkout calls payments to approve the purchase, then increments `orders:last_id`. An upstream failure returns HTTP 502.

## Run just the shop

From the repository root with the [lab prerequisites](../lab/README.md), run the following on a machine without an existing `harness` cluster. If you already ran `make demo`, the shop is running.

```sh
make cluster
make app
make alerts
```

The [base manifests](app/k8s/) deploy five services and Redis in the `shop` namespace. [Traffic](app/traffic/loadgen.yaml) starts after the workloads are ready. The [watcher](alerts/watch.ts) evaluates the [alert rules](alerts/rules.ts) against live metrics and pod readiness. Stop it with Ctrl-C and remove the cluster with `make cluster-delete`.

The [lab scenarios](../lab/scenarios/) apply Kustomize patches to the base manifests.
