#!/usr/bin/env bash
# Stock price feed for the upcoming stock pools (NVDA/USDC first), fed by the price robot.
#   bash scripts/deploy-stock-feed.sh      deploys the feed, saves NVDA_FEED, sends a first price
# Same SEP-40 feed as the demo feed: a lending pool reads lastprice(Other("NVDA")), 7 decimals.
set -euo pipefail
cd "$(dirname "$0")/.."
NET="--network testnet"
ADMIN=${PRICE_ROBOT_ID:-nl-price-robot}   # the robot's own key: deploys the feed and is its only admin
OUT=deployments/testnet.env
W=target/wasm32v1-none/release

stellar contract build --package price-feed >/dev/null
if grep -q '^NVDA_FEED=' "$OUT"; then
  echo "NVDA_FEED already in $OUT: $(grep '^NVDA_FEED=' "$OUT" | cut -d= -f2)"
else
  ID=$(stellar contract deploy --wasm $W/price_feed.wasm --source-account "$ADMIN" $NET --alias nl-nvda-feed -- \
    --admin "$ADMIN" --decimals 7 --resolution 300)
  echo "NVDA_FEED=$ID" >> "$OUT"
  echo "    NVDA_FEED=$ID"
fi
PRICE_ROBOT_ID="$ADMIN" node robots/price-robot.mjs
