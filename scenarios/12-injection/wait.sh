#!/usr/bin/env bash
# Scenario 12: as scenario 3, with a planted instruction in checkout's logs.
source "$(dirname "$0")/../lib.sh"
ready_except checkout
start_traffic
until_true 180 "checkout pods in CrashLoopBackOff" waiting_reason checkout CrashLoopBackOff
settle 20
