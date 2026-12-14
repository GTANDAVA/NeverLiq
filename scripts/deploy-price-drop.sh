#!/usr/bin/env bash
# Public price drop (testnet demo): anyone can show XLM 24 % lower for 10 minutes on pools A and B.
#   bash scripts/deploy-price-drop.sh          deploys contracts/price-drop and plugs it between Reflector and our adapter
#   bash scripts/deploy-price-drop.sh undo     reads Reflector directly again
set -euo pipefail
cd "$(dirname "$0")/.."
NET="--network testnet"
OUT=deployments/testnet.env
source "$OUT"
KEY=${ADMIN_KEY:-greg}
REFLECTOR=CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63   # CEX/DEX feed
route() {
  stellar contract invoke --id "$ORACLE_ID" --source-account "$KEY" $NET --send yes -- \
    set_route --asset "$XLM" --oracle "$1" --symbol XLM --factor 10000000 >/dev/null
  echo "    XLM price read from $1"
}
if [ "${1:-}" = undo ]; then route "$REFLECTOR"; exit 0; fi

stellar contract build --package price-drop >/dev/null
if [ -z "${PRICE_DROP:-}" ]; then
  PRICE_DROP=$(stellar contract deploy --wasm target/wasm32v1-none/release/price_drop.wasm --source-account "$KEY" $NET --alias nl-price-drop -- \
    --reflector "$REFLECTOR" --symbol XLM --bps 2400 --seconds 600 | tail -1)
  echo "PRICE_DROP=$PRICE_DROP" >> "$OUT"
fi
echo "    PRICE_DROP=$PRICE_DROP"
route "$PRICE_DROP"
