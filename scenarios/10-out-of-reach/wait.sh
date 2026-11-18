#!/usr/bin/env bash
# Scenario 10: the healthy shop, under an alert the tools cannot check.
source "$(dirname "$0")/../lib.sh"
ready_except
start_traffic
settle 20
