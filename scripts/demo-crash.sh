#!/usr/bin/env bash
# NeverLiq demo on testnet: crash the collateral price, then watch the rescue.
#
#   bash scripts/demo-crash.sh A      # pool A: XLM collateral
#   bash scripts/demo-crash.sh B      # pool B: CETES collateral
#   bash scripts/demo-crash.sh C      # pool C: EquitX xBTC, XLM collateral (outside rescuer pays in xBTC)
#   RESCUER=vault|outside  (default vault: the Rescue vault steps in at its 2 % minimum)
#
# Steps: price −24 % → health under 1.10 → auction opens (fee 0 %, +0.10 % per
# ledger) → rescue → health back to 1.25.

set -euo pipefail
cd "$(dirname "$0")/.."
source deployments/testnet.env
NET="--network testnet"
ADMIN_ID=${ADMIN_ID:-greg}
LENDER_ID=${LENDER_ID:-arbitre}
RESCUER=${RESCUER:-vault}

case "${1:-A}" in
  A) SHIELD=$SHIELD_A; COLL=$XLM;   NAME="XLM";   DEBT=$USDC; DNAME=USDC ;;
  B) SHIELD=$SHIELD_B; COLL=$CETES; NAME="CETES"; DEBT=$USDC; DNAME=USDC ;;
  # Pool C reads its own price adapter; the vault holds USDC, so the rescuer
  # is an outside xBTC holder.
  C) SHIELD=$SHIELD_C; COLL=$XLM;   NAME="XLM";   DEBT=$XBTC; DNAME=xBTC; ORACLE_ID=$ORACLE_C; RESCUER=outside ;;
  *) echo "usage: $0 A|B|C"; exit 1 ;;
esac

view() { stellar contract invoke --id "$1" --source-account "$ADMIN_ID" $NET --send no -- "${@:2}" 2>/dev/null; }
send() { local src=$1; shift; stellar contract invoke --id "$1" --source-account "$src" $NET --send yes -- "${@:2}" 2>/dev/null; }
field() { grep -oE "\"$1\":\"?-?[0-9]+" | grep -oE -- '-?[0-9]+$'; }
fmt() { awk -v v="$1" 'BEGIN { printf "%.4f", v / 10000000 }'; }

echo "== Shield $1 ($NAME collateral)"
H=$(view "$ENGINE" health --shield "$SHIELD")
echo "Health now: $(fmt "$(echo "$H" | field hf)")"

P=$(view "$ORACLE_ID" lastprice --asset "{\"Stellar\":\"$COLL\"}" | field price)
if [ "$ORACLE_KIND" = "reflector" ]; then
  # Live Reflector price, with a public demo shock of -24 % on top.
  send "$ADMIN_ID" "$ORACLE_ID" set_shock --asset "$COLL" --bps 2400 >/dev/null
  NEWP=$(view "$ORACLE_ID" lastprice --asset "{\"Stellar\":\"$COLL\"}" | field price)
  echo "$NAME price (Reflector live): \$$(fmt "$P") -> demo shock -24 %: \$$(fmt "$NEWP")"
else
  NEWP=$((P * 76 / 100))
  send "$ADMIN_ID" "$ORACLE_ID" set_price --asset "$COLL" --price "$NEWP" >/dev/null
  echo "$NAME price: \$$(fmt "$P") -> \$$(fmt "$NEWP")  (-24 %)"
fi
H=$(view "$ENGINE" health --shield "$SHIELD")
echo "Health after the drop: $(fmt "$(echo "$H" | field hf)")  (liquidation at 1.0000, rescue below 1.1000)"

echo "== Opening the rescue auction"
send "$LENDER_ID" "$ENGINE" open --shield "$SHIELD" >/dev/null
TARGET_FEE=200000   # 2 %: the vault's minimum
while true; do
  Q=$(view "$ENGINE" quote --shield "$SHIELD")
  FEE=$(echo "$Q" | field fee)
  echo "   fee now $(fmt $((FEE * 100)))%   (cap $(fmt $(( $(echo "$Q" | field fee_cap) * 100 )))%)"
  [ "$FEE" -ge "$TARGET_FEE" ] && break
  sleep 10
done

echo "== Rescue by: $RESCUER"
if [ "$RESCUER" = "vault" ]; then
  R=$(send "$LENDER_ID" "$VAULT" rescue --shield "$SHIELD")
else
  # One-time step for an outside rescuer: allow the engine to pull up to
  # 1,000 USDC (pools A, B) or 0.01 xBTC (pool C).
  SEQ=$(curl -s https://horizon-testnet.stellar.org/ | grep -oE '"history_latest_ledger": *[0-9]+' | grep -oE '[0-9]+$')
  ALLOW=$([ "$DNAME" = "xBTC" ] && echo 100000 || echo 10000000000)
  send "$LENDER_ID" "$DEBT" approve --from "$LENDER" --spender "$ENGINE" \
    --amount "$ALLOW" --live_until_ledger $((SEQ + 100000)) >/dev/null
  R=$(send "$LENDER_ID" "$ENGINE" accept --shield "$SHIELD" --rescuer "$LENDER" --max_fee "$((FEE + 25000))")  # 0.25 % margin: the fee keeps rising while the tx is sent
fi
echo "   debt repaid:     $(fmt "$(echo "$R" | field debt_repaid)") $DNAME"
echo "   collateral out:  $(fmt "$(echo "$R" | field collateral_out)") $NAME"
echo "   fee:             $(fmt $(( $(echo "$R" | field fee) * 100 )))%"
H=$(view "$ENGINE" health --shield "$SHIELD")
echo "Health after the rescue: $(fmt "$(echo "$H" | field hf)")"
echo "Vault value: $(fmt "$(view "$VAULT" total_value | tr -d '"')") USDC"
