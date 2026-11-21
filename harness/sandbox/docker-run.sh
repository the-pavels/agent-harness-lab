#!/usr/bin/env bash
# Starts one container in the harness sandbox. The eval runner uses it for
# every trial and verify-sandbox.sh for its probes, so both get exactly the
# same settings:
#   - the internal network, whose only neighbour is the egress proxy
#   - the investigator kubeconfig, read-only, and nothing else from the repo
#   - a read-only root filesystem, no capabilities, limited pids and memory
#   - your uid, so the 0600 kubeconfig is readable on Linux hosts too
#   - an init process, so stopping the run (Ctrl-C, or Stop on the page)
#     reaches the harness: Node as PID 1 would ignore SIGTERM and keep going
#
#   harness/sandbox/docker-run.sh [--out DIR] [--mount-ro SRC DST] [--entrypoint CMD] -- ARGS...
set -euo pipefail
: "${SANDBOX_KUBECONFIG:?}" "${SANDBOX_NET:?}" "${HARNESS_IMAGE:?}"
extra=()
while [ $# -gt 0 ]; do
  case $1 in
    --out) extra+=(-v "$2:/out"); shift 2 ;;
    --mount-ro) extra+=(-v "$2:$3:ro"); shift 3 ;;
    --entrypoint) extra+=(--entrypoint "$2"); shift 2 ;;
    --) shift; break ;;
    *) echo "docker-run.sh: unknown option $1" >&2; exit 2 ;;
  esac
done
exec docker run --rm --init \
  --network "$SANDBOX_NET" \
  --read-only --tmpfs /tmp:rw,size=64m \
  --cap-drop ALL --security-opt no-new-privileges \
  --pids-limit 256 --memory 512m \
  --user "$(id -u):$(id -g)" \
  -v "$SANDBOX_KUBECONFIG:/kube/config:ro" \
  ${extra[@]+"${extra[@]}"} \
  "$HARNESS_IMAGE" "$@"
