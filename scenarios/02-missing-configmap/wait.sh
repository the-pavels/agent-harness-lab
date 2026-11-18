#!/usr/bin/env bash
# Scenario 2: checkout containers cannot be created.
source "$(dirname "$0")/../lib.sh"
ready_except checkout
start_traffic
until_true 120 "checkout pods in CreateContainerConfigError" waiting_reason checkout CreateContainerConfigError
settle 20
