#!/usr/bin/env bash
# Proves the harness sandbox: from inside a container with the exact settings
# the eval runner uses, the API server is reachable through the egress proxy,
# and nothing else is (not the host, the nodes' NodePorts or the internet).
# Run via `make verify-sandbox`.
set -euo pipefail
: "${SANDBOX_KUBECONFIG:?}" "${SANDBOX_NET:?}" "${HARNESS_IMAGE:?}"
here=$(cd "$(dirname "$0")/.." && pwd)
ip() { docker inspect "$1" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' | awk '{print $1}'; }
echo "sandbox probes (network $SANDBOX_NET)"
"$here/sandbox/docker-run.sh" --mount-ro "$here/sandbox/probe.ts" /probe/probe.ts --entrypoint env -- \
  SERVER_IP="$(ip k3d-harness-server-0)" AGENT_IP="$(ip k3d-harness-agent-0)" node /probe/probe.ts
echo "all sandbox checks passed"
