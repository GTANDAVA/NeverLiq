# NeverLiq
Liquidation protection for Stellar loans: rescuers bid to save your position, you never pay more than a liquidation.

## Build and test

```
bash scripts/fetch-vendor.sh   # once: Trustless Work escrow code, read from testnet
cargo test
stellar contract build
```

- `contracts/shield`: one borrower's position on a Blend pool; owner keeps full control, the rescue engine can only `rescue`.
- `contracts/cdp-shield`: the same for an EquitX collateralized debt position (pool C, xBTC backed by XLM).
- `contracts/engine`: rescue engine: health (Blend or EquitX), reverse Dutch auction, fee capped below what a liquidation would cost, NeverLiq's 0.25 % included.
- `contracts/treasury`: receives NeverLiq's fee; only the admin can withdraw.
- `contracts/vault`: Rescue Vault: pooled USDC that always bids, earns the rescue fees.
- `contracts/pledge`: Rescue Pledges: a backer's USDC locked in a [Trustless Work](https://www.trustlesswork.com) escrow, released only to rescue a loan.
- `contracts/price-adapter`: SEP-40 adapter over Reflector (see Prices below).
- `contracts/price-feed`: hand-set SEP-40 price feed (offline demo, `ORACLE=demo`; also the NVDA feed of the price robot).
- `contracts/tap`: testnet tap of test CETES (20,000 per address, once; no admin), so anyone can open a loan on pool B from the web app (`bash scripts/deploy-tap.sh`).
- `vendor/blend`, `vendor/equitx`: the real Blend v2 and EquitX contracts, used in tests and on testnet.
- `docs/ARCHITECTURE.md`: design and roadmap.

## Who pays, who earns

The borrower pays only if the loan is rescued, on the part of the debt that was repaid:

| | Rate | Goes to |
|---|---|---|
| Rescue fee | set by the auction, about 1 % | the rescuer (Vault depositors, a pledge backer, anyone) |
| Protocol fee | 0.25 % | the NeverLiq treasury |
| **Total** | **about 1.25 %, never more than 5 %** | instead of a 10 to 14 % liquidation penalty |

Example: on a $1,000 loan, a rescue that repays $350 of debt costs about $4.38 (3.50 + 0.88). A 14 % penalty on the same $350 is $49.

- 0.25 % is a constant in the engine: nobody, the admin included, can raise it on a deployed engine.
- It is paid in the collateral token, in the same transaction as the rescue. The engine keeps nothing.
- If the treasury cannot receive it, the rescue still goes through and the rescuer gets that part.
- No fee to open a loan, no subscription, nothing when no rescue happens.

Next step, not tested with partners yet: wallets and lending apps that offer "protected by NeverLiq" to their own users.

## Testnet demo

```
bash scripts/deploy-testnet.sh          # everything, from scratch (Git Bash)
bash scripts/demo-crash.sh A            # XLM −24 %, the Rescue Vault saves the loan
RESCUER=outside bash scripts/demo-crash.sh B   # CETES −24 %, an outside rescuer saves it
bash scripts/demo-crash.sh C            # EquitX xBTC: XLM −24 %, an xBTC holder saves the CDP
bash scripts/pledge-demo.sh             # a 500 USDC pledge in a Trustless Work escrow saves pool A
```

| Pool | Protocol | Collateral type | Collateral → Debt | Liquidation cost avoided |
|---|---|---|---|---|
| A | Blend v2 | crypto | XLM → USDC | ~14 % liquidation penalty |
| B | Blend v2 | tokenized bond (Mexican Treasury bills) | CETES → USDC | ~12 % liquidation penalty |
| C | EquitX | crypto | XLM → xBTC | all collateral above the debt (~10 %) |
| D (coming soon) | Blend v2 | stock | NVDA → USDC | set when the pool opens; price from the NeverLiq price robot |

Addresses of the live deployment: `deployments/testnet.env`.

The pools run on testnet with **the settings read on mainnet** on 12 December 2026 (`scripts/mainnet-like-pools.sh`):
A = Blend "Fixed v2.1", B = the Etherfuse pool (its mainnet original is currently frozen), C = EquitX xBTC
(110 % minimum ratio, 1 % interest a year). One known difference: pool B lends up to 90 % of its USDC (95 % on the original).
`cd web && npm run check:mainnet` compares every setting with mainnet again; `-- --fix` corrects the CETES price factor.
The app computes the penalty, the maximum loan and the borrow rate live from
these contracts. What is simulated: tokens are test tokens, and the demo lender supplies 200,000 USDC
to each Blend pool and borrows 158,000 back, so the pool sits near its 80 % target usage.

## Web app (passkey wallet)

```
cd web && npm install && npx vite --port 5179     # http://localhost:5179
node e2e/flow.mjs                                 # automated end-to-end run, virtual passkey
OLD=C… NEW=C… node e2e/engine-update.mjs           # moves a Shield from an earlier engine to the current one
node e2e/pools.mjs                                # opens a real loan on pool B (CETES) and pool C (EquitX xBTC)
```

One page at a time from a side menu (a menu button on phones), night or day mode (sun / moon in the top bar), live Reflector prices in the top bar.

0. **Overview**: what a rescue is, live figures (loans protected, at risk, USDC ready, fee cap), the 4 steps, and for each market the liquidation penalty next to the rescue fee, with its live borrow APY (Blend's rate compounded daily; read from the pool: utilization, rate curve, rate modifier, backstop share). The rescue fee shown (~1.25 %, all included) is a target, not a guarantee: it is the fee at which the Rescue Vault steps in on USDC loans (pools A and B), 1 %, plus NeverLiq's 0.25 %. The Vault holds no xBTC, so on EquitX the fee depends on xBTC holders. The total is always capped at 5 %.
1. **Passkey wallet**: a Stellar smart wallet ([Passkey Kit](https://github.com/stellar/passkey-kit)) unlocked by Face ID, fingerprint or PIN. No seed phrase, no extension.
2. **Shield**: the user picks a pool (Blend A: XLM → USDC, Blend B: CETES → USDC, EquitX: XLM → xBTC) and the app deploys their own Shield on it, with test funds (XLM, or CETES from the tap). Deposit, borrow and repay are signed with the passkey; on EquitX one step deposits XLM and mints xBTC to health 1.40. A 4-step tracker shows what is done, and a pool panel shows its contract, rates, usage and how much can be borrowed.
3. **Rescue market**: live health of each loan (pools A, B, C), opening of the auction, rising fee, rescue by the vault (USDC loans) or by an xBTC holder (pool C).
4. **Rescue Vault**: value, USDC and the collateral received from rescues; yield actually earned (share price growth since the first deposit, annualized only after 30 days) and the rescue fees earned, read from the engine's `rescue_done` events. No promised rate: the vault earns only when it rescues.
5. **Rescue Pledges**: open pledges, the USDC each Trustless Work escrow holds and the fees backers have earned so far; "Rescue with a pledge" in the market once the fee reaches the backer's minimum.
6. **Demo controls** (local dev server only): an on-chain −24 % shock on XLM (pool A), CETES (pool B) or XLM as seen by pool C, and its reset.

Each health is shown on a gauge: liquidation at 1.00, rescue from 1.10, target 1.25.

## Rescue Pledges: Trustless Work

Who rescues first? The auction fee rises every ledger: a backer's pledge steps in from
its own minimum (0.5 % in the demo), the vault from 1 %, so the borrower pays the lowest fee
someone accepts. A pledge is a [Trustless Work](https://www.trustlesswork.com) single-release
escrow, created from Trustless Work's own code on testnet:

| Escrow role | Who |
|---|---|
| service provider | the backer |
| approver, release signer, receiver, dispute resolver | the NeverLiq pledge desk |
| platform (fee 0) | the NeverLiq admin |
| milestone | "Rescue a NeverLiq loan" |

The desk registers only escrows built this way, so the USDC can leave in two ways only:
a rescue (milestone approved, escrow released, collateral to the backer) or the backer's
cancellation (dispute resolved in their favour). Trustless Work keeps 0.3 %.

Fees: a small testnet fee-payer account (friendbot) pays the network fee and submits; the passkey only signs the wallet's authorization. In production this is a relayer's job.

## Prices: Reflector

Pools and NeverLiq read prices through `contracts/price-adapter`, a SEP-40 adapter over the
[Reflector](https://reflector.network) testnet oracles: XLM and USDC from the CEX/DEX feed,
CETES from the MXN rate of the FX feed × 1.2 (a CETES token is worth about 1.2 pesos: accrued interest). Prices older than 15 minutes are refused.
EquitX asks by symbol (`XLM`, `BTC`): `set_alias` maps a symbol to a token, so pool C reads
the same Reflector prices (BTC from the CEX/DEX feed).
For the demo, the admin can apply a public shock (for example −24 %) on top of the live price
(`set_shock`, visible on-chain and in the app header).

## Stock pools (coming soon): the price robot

The next market is a stock: NVDA → USDC. Its price is already on-chain, brought there by the
NeverLiq price robot (`robots/`):

1. It reads two free public sources: Yahoo Finance while New York is open, and the
   Hyperliquid oracle price of `xyz:NVDA`, which keeps trading nights and weekends.
2. It refuses a stale quote (older than 30 min), an absurd one (outside $1 to $10,000)
   and two sources more than 3 % apart. A refused price is never sent.
3. It calls `set_symbol_price("NVDA", price)` on its own price feed (`NVDA_FEED`), which a
   lending pool reads like Reflector: SEP-40 `lastprice(Other("NVDA"))`, 7 decimals.
4. It signs with its own key (`nl-price-robot`), the only admin of `NVDA_FEED` and used for nothing else.

```
(cd robots && npm ci)                         # the robot signs with the Stellar SDK
bash scripts/deploy-stock-feed.sh             # once: deploys NVDA_FEED, sends a first price
node robots/price-robot.mjs --every 300       # a new price every 5 minutes
node robots/price-robot.mjs --dry             # read and check only
node --test robots/sources.test.mjs           # 7 tests, no network
```

The web app shows the robot's price and its age in the top bar and on the NVDA row.

On GitHub, `.github/workflows/price-robot.yml` runs it every 30 minutes (and by hand from the
Actions tab). It needs the repository secret `NL_PRICE_ROBOT_SECRET`, the robot key
(`stellar keys show nl-price-robot`); without it the robot only reads and checks the price.
