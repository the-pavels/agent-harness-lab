#!/usr/bin/env bash
# Scenario 11: catalog is OOMKilled while cart logs unrelated errors.
source "$(dirname "$0")/../lib.sh"
cart_noisy() { k logs deployment/cart --tail=100 | grep -q "price sync failed"; }
ready_except catalog
start_traffic
until_true 120 "catalog container OOMKilled" last_exit catalog OOMKilled
until_true 60 "cart logging price sync errors" cart_noisy
settle 20
