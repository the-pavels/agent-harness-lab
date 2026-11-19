#!/usr/bin/env bash
# Scenario 1: every pod is healthy, but the catalog Service has no endpoints.
source "$(dirname "$0")/../lib.sh"
ready_except
start_traffic
until_true 60 "catalog Service has no endpoints" no_endpoints catalog
settle 20
