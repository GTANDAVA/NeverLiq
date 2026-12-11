#!/usr/bin/env bash
# Downloads third-party contract code that is not stored in this repository.
#
# Trustless Work escrow (single release): its repository has no license file,
# so NeverLiq does not redistribute it. The code is read from a Trustless Work
# escrow already deployed on Stellar testnet and checked against its hash.
# Needed before `cargo test` (contracts/pledge tests) and by the testnet scripts.
set -euo pipefail
cd "$(dirname "$0")/.."

TW_ESCROW=CB5FLCYCMXNRYLUB6XPPK6QWPPGWLTCTNFJNKISLP2GD5XZHVVK4LB5N
TW_HASH=71f5c9d26141fa518c9012c2fb33e640b9df2fef13c9c90370883228acfe394c

mkdir -p vendor/trustless-work
if [ ! -f vendor/trustless-work/escrow.wasm ]; then
  stellar contract fetch --id "$TW_ESCROW" --network testnet --out-file vendor/trustless-work/escrow.wasm
fi
echo "$TW_HASH  vendor/trustless-work/escrow.wasm" | sha256sum -c -
