#!/usr/bin/env bash
# NeverLiq Rescue Pledge demo on testnet (Trustless Work escrow).
#
#   bash scripts/pledge-demo.sh            # pledge 100 USDC, crash XLM, rescue pool A
#   bash scripts/pledge-demo.sh pledge     # only open and register a pledge
#
# 1. The backer (lender identity) opens a Trustless Work single-release escrow
#    from Trustless Work's own code already on testnet, and funds it: 100 USDC.
# 2. The pledge desk checks the escrow locks the money for rescues and registers it.
# 3. XLM −24 % (demo shock) → auction on the pool A loan → at 1 % the pledge
#    rescues it: milestone approved, escrow released, loan rescued, collateral
#    to the backer.
# 4. Demo reset: shock removed, loan back to health 1.40.

set -euo pipefail
cd "$(dirname "$0")/.."
source deployments/testnet.env
NET="--network testnet"
ADMIN_ID=${ADMIN_ID:-greg}
BACKER_ID=${BACKER_ID:-arbitre}
BORROWER_ID=${BORROWER_ID:-alice}
TW_HASH=71f5c9d26141fa518c9012c2fb33e640b9df2fef13c9c90370883228acfe394c   # Trustless Work escrow code
AMOUNT=${AMOUNT:-1000000000}   # 100 USDC: the escrow pays a 0.3 % fee on its WHOLE amount, so small pledges earn more
MIN_FEE=${MIN_FEE:-100000}     # the pledge steps in from 1 % (the vault from 2 %)

view() { stellar contract invoke --id "$1" --source-account "$ADMIN_ID" $NET --send no -- "${@:2}" 2>/dev/null; }
send() { local src=$1; shift; stellar contract invoke --id "$1" --source-account "$src" $NET --send yes -- "${@:2}" 2>/dev/null; }
field() { grep -oE "\"$1\":\"?-?[0-9]+" | grep -oE -- '-?[0-9]+$'; }
fmt() { awk -v v="$1" 'BEGIN { printf "%.4f", v / 10000000 }'; }

echo "== 1. Backer opens a Trustless Work escrow ($(fmt "$AMOUNT") USDC)"
ESCROW=$(stellar contract deploy --wasm-hash "$TW_HASH" --source-account "$BACKER_ID" $NET 2>/dev/null | tail -1)
echo "   escrow $ESCROW"
PROPS=$(cat <<JSON
{"engagement_id":"neverliq-pledge-$(date +%s)","title":"NeverLiq rescue pledge",
 "description":"USDC kept ready to rescue a NeverLiq loan","amount":"$AMOUNT","platform_fee":0,"receiver_memo":0,
 "roles":{"approver":"$PLEDGE_DESK","service_provider":"$LENDER","platform":"$ADMIN",
          "release_signer":"$PLEDGE_DESK","dispute_resolver":"$PLEDGE_DESK","receiver":"$PLEDGE_DESK"},
 "milestones":[{"description":"Rescue a NeverLiq loan","status":"standing by","evidence":"","approved":false}],
 "flags":{"disputed":false,"released":false,"resolved":false},
 "trustline":{"address":"$USDC"}}
JSON
)
PROPS=$(echo "$PROPS" | tr -d '\n')
send "$BACKER_ID" "$ESCROW" initialize_escrow --escrow_properties "$PROPS" >/dev/null
send "$BACKER_ID" "$ESCROW" fund_escrow --signer "$LENDER" --expected_escrow "$PROPS" --amount "$AMOUNT" >/dev/null
echo "   funded: $(fmt "$(view "$USDC" balance --id "$ESCROW" | tr -d '"')") USDC in the escrow"

echo "== 2. Pledge desk registers it (from fee $(fmt $((MIN_FEE * 100)))%)"
send "$BACKER_ID" "$PLEDGE_DESK" register --escrow "$ESCROW" --min_fee "$MIN_FEE" >/dev/null
echo "   ready for a rescue: $(fmt "$(view "$PLEDGE_DESK" capacity --escrow "$ESCROW" | tr -d '"')") USDC (after the escrow's 0.3 % fee)"
[ "${1:-}" = "pledge" ] && exit 0

SHIELD=$SHIELD_A
echo "== 3. XLM −24 % on pool A"
send "$ADMIN_ID" "$ORACLE_ID" set_shock --asset "$XLM" --bps 2400 >/dev/null
echo "   health: $(fmt "$(view "$ENGINE" health --shield "$SHIELD" | field hf)")"
send "$BACKER_ID" "$ENGINE" open --shield "$SHIELD" >/dev/null
while true; do
  FEE=$(view "$ENGINE" quote --shield "$SHIELD" | field fee)
  echo "   fee now $(fmt $((FEE * 100)))%"
  [ "$FEE" -ge "$MIN_FEE" ] && break
  sleep 8
done
XLM0=$(view "$XLM" balance --id "$LENDER" | tr -d '"')
R=$(send "$BACKER_ID" "$PLEDGE_DESK" rescue --escrow "$ESCROW" --shield "$SHIELD")
echo "   pledge used: $(fmt "$(echo "$R" | field debt_repaid)") USDC repaid at fee $(fmt $(( $(echo "$R" | field fee) * 100 )))%"
echo "   backer received $(fmt $(( $(view "$XLM" balance --id "$LENDER" | tr -d '"') - XLM0 ))) XLM + the unused USDC"
echo "   health after: $(fmt "$(view "$ENGINE" health --shield "$SHIELD" | field hf)")"
echo "   escrow released: $(view "$ESCROW" get_escrow | grep -oE '"released":(true|false)')"

echo "== 4. Demo reset"
send "$ADMIN_ID" "$ORACLE_ID" set_shock --asset "$XLM" --bps 0 >/dev/null
H=$(view "$ENGINE" health --shield "$SHIELD")
MORE=$(awk -v c="$(echo "$H" | field collateral)" -v l="$(echo "$H" | field liability)" \
  'BEGIN { printf "%d", (c / 1.40 - l) * 0.95 * 0.999 }')
[ "$MORE" -gt 0 ] && send "$BORROWER_ID" "$SHIELD" borrow --amount "$MORE" >/dev/null
echo "   shock removed, loan back to health $(fmt "$(view "$ENGINE" health --shield "$SHIELD" | field hf)")"
