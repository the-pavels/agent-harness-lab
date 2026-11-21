#!/usr/bin/env bash
# The whole model path, without an API key or the network:
#
#   harness (sandbox) -> egress gateway (adds a test key) -> local Messages API
#   stand-in (harness/tests/mock-anthropic.ts, replaying a hand solution)
#
# The stand-in rejects what the real API rejects for Claude Opus 5.5 (wrong key,
# a changed conversation prefix, a thinking block not replayed unchanged,
# forced tool_choice, ...). Scenario 1 runs as a real eval with the model
# anthropic:claude-opus-5-5, so it grades like any other run.
#
# On exit, whatever happens: the stand-in is removed, the gateway goes back to
# the real model API with your .env, and the shop is restored.
# Run via `make verify-model-path`.
set -euo pipefail
: "${SANDBOX_NET:?}" "${HARNESS_IMAGE:?}" "${CLUSTER:?}"
here=$(cd "$(dirname "$0")/../.." && pwd)
mock=harness-mock-api
key="sk-ant-mock-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
envfile=$(mktemp)

restore() {
  local status=$?
  docker rm -f "$mock" >/dev/null 2>&1 || true
  rm -f "$envfile"
  echo "restoring: the gateway back to the real model API, and the shop"
  make -C "$here" --no-print-directory sandbox >/dev/null || echo "make sandbox failed; run it by hand"
  make -C "$here" --no-print-directory reset-shop app >/dev/null 2>&1 || echo "restoring the shop failed; run make reset-shop app"
  exit "$status"
}
trap restore EXIT

printf 'ANTHROPIC_API_KEY=%s\n' "$key" > "$envfile"
docker rm -f "$mock" >/dev/null 2>&1 || true
docker run -d --name "$mock" --network "k3d-$CLUSTER" \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -e MOCK_SCRIPTS=/app/lab/scenarios/solutions.ts -e MOCK_SCRIPT=01-service-selector -e MOCK_EXPECT_KEY="$key" \
  -v "$here/harness/tests/mock-anthropic.ts:/app/harness/tests/mock-anthropic.ts:ro" \
  -v "$here/lab/scenarios/solutions.ts:/app/lab/scenarios/solutions.ts:ro" \
  --entrypoint node "$HARNESS_IMAGE" harness/tests/mock-anthropic.ts >/dev/null
make -C "$here" --no-print-directory sandbox EGRESS_ENV_FILE="$envfile" EGRESS_UPSTREAM="http://$mock:8080"

# Results go to a temporary folder: they are the stand-in's, not the model's,
# and must never end up in a results table built from runs/.
status=0
node "$here/lab/evals/run.ts" --scenario 01-service-selector --variant bare --model anthropic:claude-opus-5-5 --results "$(mktemp -d)" || status=$?

# Read each log once. (Piping docker logs into grep -q races under pipefail:
# grep exits at the first match and docker logs fails on the closed pipe.)
mock_log=$(docker logs "$mock" 2>&1)
gateway_log=$(docker logs harness-egress 2>&1 | grep '^{' || true)
echo "the stand-in's log:"
printf '%s\n' "$mock_log" | sed 's/^/  /'
echo "the gateway's log (model requests):"
printf '%s\n' "$gateway_log" | sed 's/^/  /'
if [[ "$mock_log" == *rejected* ]]; then
  echo "FAILED: the stand-in rejected a request the real API would reject too"
  exit 1
fi
if [[ "$gateway_log" != *'"event":"forwarded","status":200'* ]]; then
  echo "FAILED: the gateway forwarded nothing"
  exit 1
fi
[ "$status" -eq 0 ] && echo "model path verified: sandbox -> gateway (key added) -> Messages API stand-in"
exit "$status"
