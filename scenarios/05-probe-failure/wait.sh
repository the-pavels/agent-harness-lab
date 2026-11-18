#!/usr/bin/env bash
# Scenario 5: payments runs but never becomes ready.
source "$(dirname "$0")/../lib.sh"
ready_except payments
start_traffic
until_true 120 "readiness probe failing on payments" event Unhealthy payments-
settle 20
