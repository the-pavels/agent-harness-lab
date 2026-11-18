#!/usr/bin/env bash
# Scenario 1: checkout pods cannot pull their image.
source "$(dirname "$0")/../lib.sh"
ready_except checkout
start_traffic
until_true 120 "checkout pods in ImagePullBackOff" waiting_reason checkout ImagePullBackOff
settle 20
