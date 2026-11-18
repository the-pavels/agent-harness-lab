#!/usr/bin/env bash
# Scenario 7: the cart pod stays Pending.
source "$(dirname "$0")/../lib.sh"
ready_except cart
start_traffic
until_true 60 "FailedScheduling for cart" event FailedScheduling cart-
settle 20
