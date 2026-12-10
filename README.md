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

## Web app (passkey wallet)

```
cd web && npm install && npx vite --port 5179     # http://localhost:5179
node e2e/flow.mjs                                 # automated end-to-end run, virtual passkey
```

1. **Passkey wallet**: a Stellar smart wallet ([Passkey Kit](https://github.com/stellar/passkey-kit)) unlocked by Face ID, fingerprint or PIN. No seed phrase, no extension.
2. **Shield**: the app deploys the user's own Shield on Blend pool A. Deposit, borrow and repay are signed with the passkey.
3. **Rescue market**: live health of each loan, opening of the auction, rising fee, rescue by the vault.
4. **Rescue Vault**: value, USDC and the collateral received from rescues.

Fees: a small testnet fee-payer account (friendbot) pays the network fee and submits; the passkey only signs the wallet's authorization. In production this is a relayer's job.

## Prices: Reflector

Pools and NeverLiq read prices through `contracts/price-adapter`, a SEP-40 adapter over the
[Reflector](https://reflector.network) testnet oracles: XLM and USDC from the CEX/DEX feed,
CETES from the MXN rate of the FX feed. Prices older than 15 minutes are refused.
For the demo, the admin can apply a public shock (for example −24 %) on top of the live price
(`set_shock`, visible on-chain and in the app header).
