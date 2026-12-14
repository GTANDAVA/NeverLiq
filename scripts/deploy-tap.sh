#!/usr/bin/env bash
# Test token taps (testnet only): anyone trying the web app can open a loan on pool B or rescue one.
#   bash scripts/deploy-tap.sh         CETES: 20,000 per address, once (saves CETES_TAP)
#   bash scripts/deploy-tap.sh USDC    USDC:   1,000 per address, once (saves USDC_TAP)
#   TOPUP=1 adds 500 gifts to the tap.
# A tap has no admin: it can only hand its tokens out through drip(to).
set -euo pipefail
cd "$(dirname "$0")/.."
NET="--network testnet"
OUT=deployments/testnet.env
W=target/wasm32v1-none/release
T=${1:-CETES}
source "$OUT"                          # (holds ADMIN=<address>: the key name is set after)
ADMIN=${ADMIN_KEY:-greg}               # CLI key of the test tokens' issuer (see deploy-testnet.sh)
case "$T" in
  CETES) TOKEN=$CETES; GIFT=200000000000 ;;
  USDC)  TOKEN=$USDC;  GIFT=10000000000 ;;
  *) echo "usage: $0 CETES|USDC"; exit 1 ;;
esac

stellar contract build --package tap >/dev/null
if grep -q "^${T}_TAP=" "$OUT"; then
  TAP=$(grep "^${T}_TAP=" "$OUT" | cut -d= -f2)
  echo "${T}_TAP already in $OUT: $TAP"
else
  HASH=$(stellar contract upload --wasm $W/tap.wasm --source-account "$ADMIN" $NET)
  TAP=$(stellar contract deploy --wasm-hash "$HASH" --source-account "$ADMIN" $NET --alias "nl-$(echo "$T" | tr A-Z a-z)-tap" -- \
    --token "$TOKEN" --amount "$GIFT")
  echo "${T}_TAP=$TAP" >> "$OUT"
  echo "    ${T}_TAP=$TAP"
fi
[ "${TOPUP:-0}" = 1 ] && stellar contract invoke --id "$TOKEN" --source-account "$ADMIN" $NET -- mint --to "$TAP" --amount $((GIFT * 500)) >/dev/null
echo "    tap holds $(stellar contract invoke --id "$TOKEN" --source-account "$ADMIN" $NET --send no -- balance --id "$TAP") $T (7 decimals)"
