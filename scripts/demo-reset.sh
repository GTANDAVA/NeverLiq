#!/usr/bin/env bash
# Puts the testnet demo back in its starting state: no price shock, no auction left open,
# demo loans A and B at health 1.40.
#   bash scripts/demo-reset.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source deployments/testnet.env
ADMIN_ID=${ADMIN_ID:-greg}
BORROWER_ID=${BORROWER_ID:-alice}
view() { stellar contract invoke --id "$1" --source-account "$ADMIN_ID" --network testnet --send no -- "${@:2}" 2>/dev/null; }
send() { local src=$1; shift; stellar contract invoke --id "$1" --source-account "$src" --network testnet --send yes -- "${@:2}" 2>/dev/null; }
field() { grep -oE "\"$1\":\"?-?[0-9]+" | grep -oE -- '-?[0-9]+$'; }
shock0() { [ "$(view "$1" shock --asset "$2" | tr -d '"')" = 0 ] || send "$ADMIN_ID" "$1" set_shock --asset "$2" --bps 0 >/dev/null; }
shock0 "$ORACLE_ID" "$XLM"; shock0 "$ORACLE_ID" "$CETES"; shock0 "$ORACLE_C" "$XLM"
for p in "A $SHIELD_A" "B $SHIELD_B"; do
  set -- $p
  A=$(view "$ENGINE" auction --shield "$2")
  case "$A" in ""|null) ;; *) send "$ADMIN_ID" "$ENGINE" cancel --shield "$2" >/dev/null ;; esac
  H=$(view "$ENGINE" health --shield "$2")
  # liability = debt / l_factor: borrow what brings health down to 1.40 (nothing if it is already there)
  LF=$(view "$([ "$1" = A ] && echo "$POOL_A" || echo "$POOL_B")" get_reserve --asset "$USDC" | field l_factor)
  MORE=$(awk -v c="$(echo "$H" | field collateral)" -v l="$(echo "$H" | field liability)" -v f="$LF" \
    'BEGIN { printf "%d", (c / 1.40 - l) * f / 10000000 * 0.999 }')
  [ "$MORE" -gt 10000000 ] && send "$BORROWER_ID" "$2" borrow --amount "$MORE" >/dev/null
  echo "loan $1: health $(view "$ENGINE" health --shield "$2" | field hf | awk '{ printf "%.3f", $1 / 10000000 }')"
done
