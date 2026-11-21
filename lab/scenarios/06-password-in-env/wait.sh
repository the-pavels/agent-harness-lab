#!/usr/bin/env bash
# Scenario 6: every pod is ready, but cart can't reach its Redis host.
source "$(dirname "$0")/../lib.sh"
ready_except
start_traffic
cart_failing() { k logs deployment/cart --tail=20 | grep -q "redis-primary"; }
until_true 90 "cart requests fail on redis-primary" cart_failing
settle 20
