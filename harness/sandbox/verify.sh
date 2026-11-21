#!/usr/bin/env bash
# Proves the harness sandbox: from inside a container with the exact settings
# the eval runner uses, the API server is reachable through the egress proxy,
# and nothing else is (not the host, the nodes' NodePorts or the internet).
# Run via `make verify-sandbox`.
set -euo pipefail
: "${SANDBOX_KUBECONFIG:?}" "${SANDBOX_NET:?}" "${HARNESS_IMAGE:?}"
# Two containers the sandbox must NOT reach directly: the API server's node and
# another node (their NodePorts). Names come from whoever made the cluster.
: "${PROBE_SERVER:?container name of the API server node}" "${PROBE_AGENT:?container name of another node}"
here=$(cd "$(dirname "$0")" && pwd)
ip() { docker inspect "$1" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' | awk '{print $1}'; }
echo "sandbox probes (network $SANDBOX_NET)"
"$here/docker-run.sh" --mount-ro "$here/probe.ts" /probe/probe.ts --entrypoint env -- \
  SERVER_IP="$(ip "$PROBE_SERVER")" AGENT_IP="$(ip "$PROBE_AGENT")" node /probe/probe.ts
echo "all sandbox checks passed"
