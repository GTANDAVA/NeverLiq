#!/usr/bin/env bash
# Test CETES tap (testnet only): lets anyone trying the web app open a loan on pool B.
#   bash scripts/deploy-tap.sh      deploys the tap (20,000 CETES per address, once), saves CETES_TAP; TOPUP=1 adds 10,000,000 CETES
# The tap has no admin: it can only hand its CETES out through drip(to).
set -euo pipefail
cd "$(dirname "$0")/.."
NET="--network testnet"
OUT=deployments/testnet.env
W=target/wasm32v1-none/release
source "$OUT"                          # (holds ADMIN=<address>: the key name is set after)
ADMIN=${ADMIN_KEY:-greg}               # CLI key of the test CETES issuer (see deploy-testnet.sh)

stellar contract build --package tap >/dev/null
if grep -q '^CETES_TAP=' "$OUT"; then
  TAP=$(grep '^CETES_TAP=' "$OUT" | cut -d= -f2)
  echo "CETES_TAP already in $OUT: $TAP"
else
  HASH=$(stellar contract upload --wasm $W/tap.wasm --source-account "$ADMIN" $NET)
  TAP=$(stellar contract deploy --wasm-hash "$HASH" --source-account "$ADMIN" $NET --alias nl-cetes-tap -- \
    --token "$CETES" --amount 200000000000)
  echo "CETES_TAP=$TAP" >> "$OUT"
  echo "    CETES_TAP=$TAP"
fi
# TOPUP=1: 10,000,000 more test CETES (500 drips of 20,000).
[ "${TOPUP:-0}" = 1 ] && stellar contract invoke --id "$CETES" --source-account "$ADMIN" $NET -- mint --to "$TAP" --amount 100000000000000 >/dev/null
echo "    tap holds $(stellar contract invoke --id "$CETES" --source-account "$ADMIN" $NET --send no -- balance --id "$TAP") (7 decimals)"
