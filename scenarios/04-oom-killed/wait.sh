#!/usr/bin/env bash
# Scenario 4: catalog is killed for exceeding its memory limit.
source "$(dirname "$0")/../lib.sh"
ready_except catalog
start_traffic
until_true 120 "catalog container OOMKilled" last_exit catalog OOMKilled
settle 20
