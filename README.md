# NeverLiq
Liquidation protection for Stellar loans: rescuers bid to save your position, you never pay more than a liquidation.

## Build and test

```
cargo test
stellar contract build
```

- `contracts/shield`: one borrower's position on a Blend pool; owner keeps full control, the rescue engine can only `rescue`.
- `contracts/engine`: rescue engine: health, reverse Dutch auction, fee capped below the platform liquidation premium.
- `contracts/vault`: Rescue Vault: pooled USDC that always bids, earns the rescue fees.
- `contracts/price-feed`: SEP-40 price feed for the testnet demo.
- `docs/ARCHITECTURE.md`: design and roadmap.

## Testnet demo

```
bash scripts/deploy-testnet.sh          # everything, from scratch (Git Bash)
bash scripts/demo-crash.sh A            # XLM −24 %, the Rescue Vault saves the loan
RESCUER=outside bash scripts/demo-crash.sh B   # CETES −24 %, an outside rescuer saves it
```

Addresses of the live deployment: `deployments/testnet.env`.
