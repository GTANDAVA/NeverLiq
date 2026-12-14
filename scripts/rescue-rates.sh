#!/usr/bin/env bash
# Rates of the rescue auction on an existing testnet deployment (settings only, nothing is redeployed):
#   bash scripts/rescue-rates.sh
#   auction  +0.10 % per ledger (~5 s): 1 % after ~50 s, 2 % after ~100 s
#   pledges  from 1 % (each backer chooses; pledge-demo.sh uses 1 %)
#   Vault    from 2 %: the last resort, so it comes after the pledges
set -euo pipefail
cd "$(dirname "$0")/.."
source deployments/testnet.env
ADMIN_ID=${ADMIN_ID:-greg}
inv() { stellar contract invoke --id "$1" --source-account "$ADMIN_ID" --network testnet --send "$2" -- "${@:3}" 2>/dev/null; }
inv "$ENGINE" yes set_settings --new_settings '{"cap_share":"5000000","fee_step":"10000","max_fee":"500000","target_hf":"12500000","trigger_hf":"11000000"}' >/dev/null
inv "$VAULT" yes set_limits --limits '{"max_share":"5000000","min_fee":"200000","min_hf":"10000000"}' >/dev/null
echo "engine $(inv "$ENGINE" no settings)"
echo "vault  $(inv "$VAULT" no limits)"
