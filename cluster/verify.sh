#!/usr/bin/env bash
# Checks the harness cluster before any eval run:
#   1. it is the k3d harness cluster, not whatever the default context points at
#   2. the investigator's RBAC wall: reads in shop allowed, everything else denied
#   3. node behaviours the scenarios rely on: OOMKilled, FailedScheduling,
#      NetworkPolicy enforcement
# Exits non-zero if any check fails. A probe whose image cannot be pulled is
# reported as BROKEN, not as a failed check.
set -uo pipefail
: "${KUBECTL:?}" "${KUBECONFIG:?}" "${INVESTIGATOR_KUBECONFIG:?}"

here=$(cd "$(dirname "$0")" && pwd)
fails=0
pass()   { printf '  ok      %s\n' "$1"; }
fail()   { printf '  FAIL    %s\n' "$1"; fails=$((fails + 1)); }
broken() { printf '  BROKEN  %s\n' "$1"; fails=$((fails + 1)); }

admin() { "$KUBECTL" --kubeconfig "$KUBECONFIG" "$@"; }
inv()   { "$KUBECTL" --kubeconfig "$INVESTIGATOR_KUBECONFIG" "$@"; }

echo "cluster identity"
nodes=$(admin get nodes -o name 2>&1)
if [ -n "$nodes" ] && ! grep -qv '^node/k3d-harness-' <<<"$nodes"; then
  pass "all nodes are k3d-harness-* ($(wc -l <<<"$nodes" | tr -d ' ') nodes)"
else
  echo "  FAIL    not the harness cluster, stopping: $nodes"
  exit 1
fi
admin version -o json | jq -r '"  info    client \(.clientVersion.gitVersion), server \(.serverVersion.gitVersion)"'
# A Docker Desktop restart can leave agents NotReady while the server is fine;
# the probes below would still pass on the server node alone.
not_ready=$(admin get nodes -o jsonpath='{range .items[*]}{.metadata.name}={.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}' | grep -v '=True$')
if [ -z "$not_ready" ]; then pass "all nodes Ready"; else fail "nodes not Ready: $(tr '\n' ' ' <<<"$not_ready")"; fi

# can EXPECT VERB RESOURCE [NAMESPACE]   (no namespace argument = cluster scope)
can() {
  local expect=$1 verb=$2 res=$3 ns=${4:-} got label
  if [ -n "$ns" ]; then
    got=$(inv auth can-i "$verb" "$res" -n "$ns" 2>/dev/null)
    label="$verb $res -n $ns"
  else
    # --all-namespaces, or can-i silently uses the kubeconfig's default
    # namespace (shop), where `view` may read the shop Namespace object itself.
    got=$(inv auth can-i "$verb" "$res" --all-namespaces 2>/dev/null)
    label="$verb $res (cluster)"
  fi
  got=${got%% *}
  if [ "$got" = "$expect" ]; then pass "$label: $got"; else fail "$label: got '${got:-error}', want $expect"; fi
}

echo "RBAC: allowed reads in shop (the brief's kind enum)"
for kind in pods deployments.apps replicasets.apps statefulsets.apps daemonsets.apps \
            jobs.batch services endpointslices.discovery.k8s.io persistentvolumeclaims configmaps; do
  can yes get  "$kind" shop
  can yes list "$kind" shop
done
can yes get  pods/log shop
can yes list events   shop
can yes list events.events.k8s.io shop

echo "RBAC: denied"
can no get    secrets shop
can no list   secrets shop
can no create pods/exec shop
can no create pods/portforward shop
can no create pods/eviction shop
can no delete pods shop
can no create pods shop
can no delete deployments.apps shop
can no patch  deployments.apps shop
can no update deployments.apps/scale shop
can no create configmaps shop
can no list   roles.rbac.authorization.k8s.io shop
can no list   pods kube-system
can no get    pods/log kube-system
can no list   pods default
can no list   pods viz
can no get    nodes
can no list   namespaces

echo "RBAC: topology page (viz) reads shop, nothing more"
vizcan() {
  local expect=$1 verb=$2 res=$3 ns=$4 got
  got=$(admin auth can-i "$verb" "$res" -n "$ns" --as=system:serviceaccount:viz:viz 2>/dev/null)
  got=${got%% *}
  if [ "$got" = "$expect" ]; then pass "viz $verb $res -n $ns: $got"; else fail "viz $verb $res -n $ns: got '${got:-error}', want $expect"; fi
}
vizcan yes list pods shop
vizcan yes list events shop
vizcan no  get  secrets shop
vizcan no  delete pods shop
vizcan no  list pods kube-system

echo "behaviour probes (namespace probe)"
admin delete namespace probe --ignore-not-found --wait=true >/dev/null
admin create namespace probe >/dev/null
trap 'admin delete namespace probe --ignore-not-found --wait=false >/dev/null' EXIT

# image_broken POD: true if the pod is stuck pulling its image
image_broken() {
  admin -n probe get pod "$1" -o jsonpath='{.status.containerStatuses[*].state.waiting.reason}' 2>/dev/null \
    | grep -Eq 'ErrImagePull|ImagePullBackOff|InvalidImageName'
}

admin apply -f "$here/probes/oom.yaml" -f "$here/probes/unschedulable.yaml" -f "$here/probes/netpol.yaml" >/dev/null

# OOM: the terminated reason must be exactly OOMKilled.
reason=""
for _ in $(seq 1 90); do
  reason=$(admin -n probe get pod oom -o jsonpath='{.status.containerStatuses[0].state.terminated.reason}' 2>/dev/null)
  [ -n "$reason" ] && break
  image_broken oom && break
  sleep 2
done
if image_broken oom; then broken "OOM probe: image pull failed"
elif [ "$reason" = "OOMKilled" ]; then pass "memory limit enforced: terminated reason OOMKilled"
else fail "memory limit: terminated reason '${reason:-none after 180s}', want OOMKilled"; fi

# Unschedulable: PodScheduled=False/Unschedulable and a FailedScheduling event.
sched=""
for _ in $(seq 1 30); do
  sched=$(admin -n probe get pod big -o jsonpath='{.status.conditions[?(@.type=="PodScheduled")].reason}' 2>/dev/null)
  [ -n "$sched" ] && break
  sleep 2
done
event=$(admin -n probe get events --field-selector involvedObject.name=big,reason=FailedScheduling -o jsonpath='{.items[0].message}' 2>/dev/null)
if [ "$sched" = "Unschedulable" ] && [ -n "$event" ]; then pass "oversized request: Unschedulable, event: $event"
else fail "oversized request: PodScheduled reason '${sched:-none}', FailedScheduling event '${event:-none}'"; fi

# NetworkPolicy: traffic must work first, then stop after deny-all.
if ! admin -n probe wait --for=condition=Ready pod/web pod/client --timeout=180s >/dev/null 2>&1; then
  if image_broken web || image_broken client; then broken "NetworkPolicy probe: image pull failed"
  else fail "NetworkPolicy probe: pods not ready after 180s"; fi
else
  ip=$(admin -n probe get pod web -o jsonpath='{.status.podIP}')
  fetch() { admin -n probe exec client -- wget -qO- -T 2 "http://$ip:8080/" 2>/dev/null; }
  if [ "$(fetch)" != "ok" ]; then
    broken "NetworkPolicy probe: client cannot reach web even before the policy"
  else
    admin apply -f "$here/probes/netpol-deny.yaml" >/dev/null
    blocked=no
    for _ in $(seq 1 15); do
      if [ "$(fetch)" != "ok" ]; then blocked=yes; break; fi
      sleep 2
    done
    if [ "$blocked" = yes ]; then pass "NetworkPolicy enforced: reachable before deny-all, blocked after"
    else fail "NetworkPolicy not enforced: still reachable 30s after deny-all"; fi
  fi
fi

echo
if [ "$fails" -eq 0 ]; then echo "all checks passed"; else echo "$fails check(s) failed"; fi
[ "$fails" -eq 0 ]
