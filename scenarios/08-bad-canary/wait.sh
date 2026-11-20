#!/usr/bin/env bash
# Scenario 8: every pod is ready; the cart canary fails its share of requests.
source "$(dirname "$0")/../lib.sh"
ready_except
start_traffic
canary_failing() { k logs deployment/cart-canary --tail=50 | grep -q "redis-v2:6379 failed"; }
until_true 90 "cart-canary failing on redis-v2" canary_failing
settle 20
