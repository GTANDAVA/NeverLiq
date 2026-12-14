# EquitX xAsset contract (vendored for tests and testnet)

`xasset.wasm` is the EquitX xAsset contract (synthetic asset + collateralized
debt positions + stability pool), fetched unchanged from the live mainnet xBTC
contract `CDXPUKGX5UFCEV77EVK6ZUG5GLSKZHIGSN6Z75TZOFAYKPZ62Y4K5FFD`:

    stellar contract fetch --id CDXPUKGX5UFCEV77EVK6ZUG5GLSKZHIGSN6Z75TZOFAYKPZ62Y4K5FFD \
      --rpc-url https://mainnet.sorobanrpc.com \
      --network-passphrase "Public Global Stellar Network ; September 2015" \
      --out-file vendor/equitx/xasset.wasm

Source: the EquitXCompany/equitx-project repository on GitHub, no longer public on 14 December 2026 (Apache License 2.0,
© The Aha Company). NeverLiq does not modify it: the unit tests load it with
`contractimport!`, and `scripts/deploy-testnet.sh` uploads it to testnet to run
pool C (xBTC, XLM collateral) with the same code as mainnet.
