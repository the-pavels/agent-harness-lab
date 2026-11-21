# service/

The system the agent investigates: a small demo shop on a local k3s cluster. It knows nothing about the harness or the scenarios. Nothing in here imports from `harness/` or `lab/` (`make check` enforces that).

```sh
make cluster    # k3d cluster "harness" and an empty shop namespace
make app        # the healthy shop, with background traffic
make alerts     # print the shop's alerts as they fire and resolve
```

## What's here

- `app/app.ts`: one small HTTP service that plays any of six roles, picked by the `SERVICE` environment variable: `frontend`, `catalog`, `cart`, `checkout`, `payments` and `loadgen`. Node built-ins only. Each role reads its dependencies from required environment variables and exits with a clear message if one is missing. It never exits because a dependency is down: that request fails with a 502 and a log line. `LOG_LEVEL=debug` turns on a steady stream of debug lines, like a service left in debug mode.
- `app/k8s/`: the healthy shop as a kustomization (namespace `shop`): five Deployments and a Redis StatefulSet.
- `app/traffic/loadgen.yaml`: background traffic, applied only once everything else is ready, so a fresh shop has clean logs.
- `app/namespace.yaml`: the namespace on its own, so it can be recreated empty.
- `alerts/rules.ts`: the shop's alert rules: pods not ready, requests failing. They name symptoms only, never a cause such as OOMKilled. Pure, so they're unit-tested without a cluster. `alerts/watch.ts` evaluates them against the live shop.
- `tests/`: unit tests for the alert rules.
- `service.mk`: the make targets above.

The lab breaks this shop by layering one small kustomize patch on top of `app/k8s` per scenario (`lab/scenarios/*/kustomization.yaml`). The shop itself has no idea it is being tested.
