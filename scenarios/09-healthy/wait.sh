#!/usr/bin/env bash
# Scenario 9: the healthy shop.
source "$(dirname "$0")/../lib.sh"
ready_except
start_traffic
settle 20
