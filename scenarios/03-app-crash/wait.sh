#!/usr/bin/env bash
# Scenario 3: checkout starts, logs the missing setting and exits.
source "$(dirname "$0")/../lib.sh"
ready_except checkout
start_traffic
until_true 180 "checkout pods in CrashLoopBackOff" waiting_reason checkout CrashLoopBackOff
settle 20
