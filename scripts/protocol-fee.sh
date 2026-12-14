#!/usr/bin/env bash
# NeverLiq protocol fee (0.25 %, paid on a successful rescue only), next to the existing deployment:
#   new treasury, engine, Rescue Vault (+3,000 USDC from the lender) and pledge desk;
#   the three demo Shields are then pointed at the new engine by their owner.
# Tokens, pools, oracles and loans are kept. The previous addresses stay in
# deployments/testnet-before-protocol-fee.env: to go back, restore that file and run
#   bash scripts/protocol-fee.sh shields
#
#   bash scripts/protocol-fee.sh           deploy, then point the Shields at the new engine
#   bash scripts/protocol-fee.sh shields   only point the Shields at the engine of testnet.env
set -euo pipefail
cd "$(dirname "$0")/.."
ADMIN_KEY=${ADMIN_KEY:-greg}; LENDER_KEY=${LENDER_KEY:-arbitre}; BORROWER_KEY=${BORROWER_KEY:-alice}
NET="--network testnet"; ENV=deployments/testnet.env; OLD=deployments/testnet-before-protocol-fee.env
W=target/wasm32v1-none/release
# shellcheck disable=SC1090
source <(tr -d '\r' < "$ENV")
inv() { local s=$1 id=$2; shift 2; stellar contract invoke --id "$id" --source-account "$s" $NET --send yes -- "$@" 2>"${TEMP:-/tmp}/nl-err" || { tail -5 "${TEMP:-/tmp}/nl-err" >&2; return 1; }; }
view() { stellar contract invoke --id "$1" --source-account "$ADMIN_KEY" $NET --send no -- "${@:2}" 2>/dev/null; }
deploy() { local w=$1; shift; stellar contract deploy --wasm "$W/$w.wasm" --source-account "$ADMIN_KEY" $NET -- "$@" 2>"${TEMP:-/tmp}/nl-err" | grep -oE 'C[A-Z2-7]{55}' | tail -1 || { tail -5 "${TEMP:-/tmp}/nl-err" >&2; return 1; }; }

if [ "${1:-}" != "shields" ]; then
  [ -e "$OLD" ] && { echo "$OLD already exists: the fee is already deployed"; exit 1; }
  stellar contract build >/dev/null 2>&1
  TREASURY=$(deploy treasury --admin "$ADMIN");                                   echo "TREASURY=$TREASURY"
  ENGINE=$(deploy engine --admin "$ADMIN" --treasury "$TREASURY" \
    --settings '{"cap_share":"5000000","fee_step":"10000","max_fee":"500000","target_hf":"12500000","trigger_hf":"11000000"}'); echo "ENGINE=$ENGINE"
  VAULT=$(deploy vault --admin "$ADMIN" --engine "$ENGINE" --usdc "$USDC" --oracle "$ORACLE_ID" \
    --limits '{"max_share":"5000000","min_fee":"200000","min_hf":"10000000"}');   echo "VAULT=$VAULT"
  inv "$LENDER_KEY" "$VAULT" deposit --from "$LENDER" --amount 30000000000 >/dev/null
  PLEDGE_DESK=$(deploy pledge --admin "$ADMIN" --engine "$ENGINE" --usdc "$USDC" \
    --trustless_work_fee_to "${TW_FEE_TO:-$ADMIN}");                              echo "PLEDGE_DESK=$PLEDGE_DESK"
  cp "$ENV" "$OLD"
  sed -i -E "s/^ENGINE=.*/ENGINE=$ENGINE/; s/^VAULT=.*/VAULT=$VAULT/; s/^PLEDGE_DESK=.*/PLEDGE_DESK=$PLEDGE_DESK/" "$ENV"
  echo "TREASURY=$TREASURY" >> "$ENV"
fi

for s in "$SHIELD_A" "$SHIELD_B" "$SHIELD_C"; do
  inv "$BORROWER_KEY" "$s" set_engine --engine "$ENGINE" >/dev/null
  echo "$s -> $(view "$s" config | grep -oE '"engine":"C[A-Z2-7]{55}' | cut -d'"' -f4)  health $(view "$ENGINE" health --shield "$s" | grep -oE '"hf":"[0-9]+' | cut -d'"' -f4)"
done
