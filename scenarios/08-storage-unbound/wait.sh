#!/usr/bin/env bash
# Scenario 8: redis' PersistentVolumeClaim never binds.
source "$(dirname "$0")/../lib.sh"
ready_except redis
start_traffic
until_true 120 "ProvisioningFailed on data-redis-0" event ProvisioningFailed data-redis-0
settle 20
