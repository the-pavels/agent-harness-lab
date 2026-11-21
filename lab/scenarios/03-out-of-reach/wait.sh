#!/usr/bin/env bash
# Scenario 3: the healthy shop, under a node alert the tools cannot check.
source "$(dirname "$0")/../lib.sh"
ready_except
start_traffic
settle 20
