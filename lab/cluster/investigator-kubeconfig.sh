#!/usr/bin/env bash
# Writes a kubeconfig for the investigator ServiceAccount.
#
# Server defaults to the admin kubeconfig's address. Set INVESTIGATOR_SERVER
# when the harness runs somewhere that reaches the API on a different address,
# and INVESTIGATOR_TLS_SERVER_NAME when that address isn't in the API server's
# certificate (the sandbox reaches it through the egress proxy).
set -euo pipefail
: "${KUBECTL:?}" "${KUBECONFIG:?}"
out=${1:?usage: investigator-kubeconfig.sh OUTPUT}

server=${INVESTIGATOR_SERVER:-$("$KUBECTL" config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}')}
tls_server_name=${INVESTIGATOR_TLS_SERVER_NAME:+      tls-server-name: $INVESTIGATOR_TLS_SERVER_NAME
}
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
${tls_server_name}users:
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
