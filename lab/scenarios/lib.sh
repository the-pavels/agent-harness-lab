# Helpers for scenario wait.sh scripts. Sourced, not run.
#
# A scenario is applied to an empty shop namespace (make break). Its wait.sh
# then brings the rest of the shop up, starts background traffic, and blocks
# until the fault is visible, so the agent never inspects a cluster that is
# not broken yet. Exits non-zero if the symptom does not appear in time.
#
# Needs KUBECTL and KUBECONFIG from the Makefile.
#
# Each scenario folder holds:
#   kustomization.yaml  the healthy shop (service/app/k8s) plus one fault
#   alert.txt           what the agent is told
#   wait.sh             bring-up and the symptom to wait for
#   expected.json       the answer key for the grader and make verify-alerts
#                       (never shown to the agent)
set -euo pipefail
: "${KUBECTL:?}" "${KUBECONFIG:?}"

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
NS=shop

k() { "$KUBECTL" -n "$NS" "$@"; }

# ready_except NAME...: wait for every Deployment and StatefulSet to roll out,
# except the named (broken) ones.
ready_except() {
  local skip=" $* " obj
  echo "bringing up the rest of the shop"
  for obj in $(k get deployments,statefulsets -o name); do
    case "$skip" in *" ${obj#*/} "*) continue ;; esac
    k rollout status "$obj" --timeout=180s >/dev/null || { echo "rollout did not finish: $obj" >&2; return 1; }
  done
}

# start_traffic: background requests, started only after the healthy part is up.
start_traffic() {
  echo "starting traffic"
  "$KUBECTL" apply -f "$ROOT/service/app/traffic/loadgen.yaml" >/dev/null
  k rollout status deployment/loadgen --timeout=60s >/dev/null
}

# until_true SECONDS DESCRIPTION COMMAND...: poll COMMAND every 2s.
until_true() {
  local timeout=$1 what=$2 waited=0
  shift 2
  echo "waiting for: $what"
  while [ "$waited" -lt "$timeout" ]; do
    if "$@" >/dev/null 2>&1; then echo "symptom visible: $what"; return 0; fi
    sleep 2
    waited=$((waited + 2))
  done
  echo "timed out after ${timeout}s waiting for: $what" >&2
  return 1
}

# Conditions for until_true. APP is the pods' app label.

# waiting_reason APP REASON: some pod of APP is waiting with REASON.
waiting_reason() {
  k get pods -l app="$1" -o jsonpath='{range .items[*]}{.status.containerStatuses[*].state.waiting.reason}{"\n"}{end}' | grep -qx "$2"
}

# last_exit APP REASON: some pod of APP last terminated with REASON.
last_exit() {
  k get pods -l app="$1" -o jsonpath='{range .items[*]}{.status.containerStatuses[*].lastState.terminated.reason}{"\n"}{end}' | grep -qx "$2"
}

# event REASON OBJECT_PREFIX: a Warning event with REASON on an object whose
# name starts with OBJECT_PREFIX.
event() {
  k get events --field-selector type=Warning,reason="$1" -o jsonpath='{range .items[*]}{.involvedObject.name}{"\n"}{end}' | grep -q "^$2"
}

# no_endpoints SERVICE: the Service has no ready endpoints while it exists.
no_endpoints() {
  k get service "$1" >/dev/null &&
    [ -z "$(k get endpointslices -l kubernetes.io/service-name="$1" -o jsonpath='{.items[*].endpoints[?(@.conditions.ready==true)].addresses[*]}')" ]
}

# settle SECONDS: let traffic run against the fault so logs look lived-in.
settle() {
  echo "letting traffic run for ${1}s"
  sleep "$1"
}
