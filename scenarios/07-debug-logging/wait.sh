#!/usr/bin/env bash
# Scenario 7: every pod is ready; checkouts fail on payments, under debug noise.
source "$(dirname "$0")/../lib.sh"
ready_except
start_traffic
checkout_failing() { [ "$(k logs -l app=checkout --tail=2000 | grep -c "ERROR.*payments:8443")" -gt 0 ]; }
until_true 90 "checkout failing on payments:8443" checkout_failing
settle 20
