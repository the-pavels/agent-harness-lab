#!/usr/bin/env bash
# Writes a kubeconfig for the investigator ServiceAccount.
#
# Server defaults to the admin kubeconfig's address. Set INVESTIGATOR_SERVER
# when the harness runs somewhere that reaches the API on a different address
# (for example inside a container on the k3d network).
set -euo pipefail
: "${KUBECTL:?}" "${KUBECONFIG:?}"
out=${1:?usage: investigator-kubeconfig.sh OUTPUT}

server=${INVESTIGATOR_SERVER:-$("$KUBECTL" config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}')}
ca=$("$KUBECTL" config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')
token=$("$KUBECTL" -n harness-system create token investigator --duration=24h)

umask 077
cat > "$out" <<EOF
apiVersion: v1
kind: Config
clusters:
  - name: harness
    cluster:
      server: $server
      certificate-authority-data: $ca
users:
  - name: investigator
    user:
      token: $token
contexts:
  - name: investigator
    context:
      cluster: harness
      user: investigator
      namespace: shop
current-context: investigator
EOF
echo "wrote $out (server $server, token valid 24h)"
