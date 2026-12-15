# NeverLiq: architecture

> Liquidation protection for Stellar loans: rescuers bid to save your position,
> you never pay more than a liquidation.

## 1. The problem

On a lending protocol, when the value of your collateral falls too close to your
debt, your position is **liquidated**: a liquidator repays part of your debt and
takes a slice of your collateral **at a discount**. That discount is your loss.

NeverLiq steps in **before** that point. It repays a small part of the debt
while the position is still healthy enough, takes back only the matching
collateral plus a **rescue fee that is always lower than the liquidation
penalty**, and leaves the position safe again.

## 2. The key constraint (why a "Shield account" is needed)

Blend v2 `pool.submit(from, spender, to, requests)` calls `from.require_auth()`
whenever someone else touches `from`'s position. Nobody can repay a borrower's
debt on Blend without the borrower's authorization.

So the position is opened **through a NeverLiq Shield account**: a small
contract owned by the user. The Shield account is the Blend `from`. It obeys two
parties only:

- **the owner** (the user, via passkey smart wallet or Varial, ex-Freighter): full control;
- **the NeverLiq rescue engine**: one narrow right, `rescue()`, allowed only when
  the position is at risk, and capped.

EquitX works the same way (`repay_debt(lender, …)` needs the lender), so the
same Shield account pattern covers it.

## 3. Building blocks

```mermaid
flowchart LR
    U[User<br/>passkey wallet] -->|owns| S[Shield account<br/>1 per position]
    S -->|borrows / repays| A1[Blend adapter]
    S -->|mints / repays| A2[EquitX adapter]
    A1 --> B[(Blend pool)]
    A2 --> E[(EquitX xAsset)]
    O[Reflector oracle] -->|prices| R
    R[Rescue engine<br/>reverse Dutch auction] -->|rescue| S
    X[Outside rescuers] -->|accept offer| R
    V[Rescue Vault<br/>USDC from depositors] -->|default rescuer| R
    D[Depositors] -->|USDC in, shares out| V
```

| Block | Role | Analogy |
|---|---|---|
| Shield account | Holds the user's position on the lending protocol | The car, registered in your name, with a spare key left at the garage |
| Rescue engine | Detects risk, runs the auction, executes the rescue | The garage that comes to fix the car before it breaks down |
| Rescue Vault | Pooled USDC that always bids, earns the rescue fees | The neighbourhood fire fund |
| Adapters | Translate "repay X, withdraw Y" for each protocol | Universal charger plugs |
| Reflector | Prices of XLM, BTC, CETES… | The thermometer |

## 4. Rescue flow

1. **Watch** — anyone (a bot, a rescuer, the UI) calls `engine.check(position)`.
   The engine reads the health factor through the adapter (prices from the
   protocol's oracle / Reflector).
2. **Open** — if `health < trigger` (e.g. 1.10, liquidation is at 1.00), the
   engine opens a **reverse Dutch auction**: the rescue fee starts at **0 %** and
   rises a little every ledger, up to a **cap** set **below** the protocol's
   liquidation penalty.
3. **Accept** — the first rescuer to accept the current fee wins. That is the
   lowest fee anyone was willing to take, so the borrower pays the fair price.
   The **Rescue Vault** is always in the auction at its own minimum fee, so
   there is always a winner.
4. **Execute** — in one transaction:
   - the rescuer sends `X` USDC;
   - the Shield account repays `X` of debt;
   - the Shield account withdraws collateral worth `X × (1 + fee)` to the rescuer;
   - the engine checks that health is now `≥ target` (e.g. 1.25), otherwise the
     whole transaction is reverted.
5. **Settle** — the vault (if it was the rescuer) books the collateral it
   received; depositors' shares now include the fee earned.

Guarantee written in the contract: `fee ≤ cap < liquidation penalty`. The
borrower **never pays more than a liquidation**.

## 5. Rescue Vault

- `deposit(usdc)` → mints vault shares; `withdraw(shares)` → burns them.
- Only the rescue engine can draw from it, and only inside a rescue that ends
  with a healthy position.
- Risk limits: max share of the vault per position, only positions above a
  minimum health (no catching falling knives).
- Yield comes **only** from rescue fees. No token, no emissions.

## 6. Demo scope (testnet)

| Pool | Protocol | Collateral → Debt | Status |
|---|---|---|---|
| A | Blend (own testnet pool) | XLM → USDC | core |
| B | Blend (own testnet pool) | CETES (test token mirroring Etherfuse CETES) → USDC | core |
| C | EquitX (mainnet code redeployed on testnet) | XLM → xBTC | done |

On testnet, anyone can drop the price of XLM for 10 minutes (`contracts/price-drop`) and
watch the rescue happen before the liquidation.

## 7. Ecosystem tools

- **Reflector** — prices (must-have).
- **Passkey Kit / Smart Wallets** — seedless onboarding; the passkey owns the
  Shield account (must-have).
- **Trustless Work**: escrow for outside rescuers' pledges (done, block 7).

## 8. Build order

1. Shield account + Blend adapter, unit tests with a Blend test fixture.
2. Rescue engine (reverse Dutch auction, health checks).
3. Rescue Vault.
4. Testnet deploy: pools A and B, price drop script, end-to-end rescue.
5. Reflector wiring, passkey front end.
6. EquitX adapter (pool C). Done.
7. Trustless Work (optional): Rescue Pledges. Done.

## 8b. Later improvements

- Rescue Vault for pool C: hold xBTC too (or buy it on a DEX at rescue time),
  so the vault also rescues EquitX loans.
- Rescue Vault: right after each rescue, swap the collateral it received
  (XLM, CETES…) back to USDC on a Stellar DEX (e.g. Soroswap), so depositors
  are not exposed to the collateral price after the rescue.

## 9. Choices made

- The fee cap: 5 %, or half of the pool's liquidation penalty if that is lower.
- The Vault keeps the collateral it receives (XLM, CETES…). Swapping it to USDC is a next step.
- Who opens the auctions: the guardian robot (`robots/guardian.mjs`), or anyone.

## 10. Progress

- **Block 1 done**: `contracts/shield` (Shield account + Blend adapter) and
  `contracts/price-feed` (SEP-40 demo feed). Tests run against real Blend v2
  contracts deployed in the test environment (`vendor/blend`).
- **Block 2 done**: `contracts/engine` (rescue engine). Health computed like
  Blend v2 (b/d rates, collateral and liability factors, pool oracle). Reverse
  Dutch auction: fee starts at 0, +`fee_step` per ledger, capped at
  `min(max_fee, cap_share × liquidation premium)`. Blend v2 liquidation premium
  = (1 − avg c_factor × avg l_factor) ÷ 2 (pool/src/auctions/user_liquidation_auction.rs).
  Default: 5 % ceiling, half the premium. Rescue sized to reach the target
  health; reverted if health is not back above the trigger.
- **Block 3 done**: `contracts/vault` (Rescue Vault). USDC deposits for shares
  (priced on total value: USDC + collateral at oracle prices), in-kind pro-rata
  withdrawals. Anyone can trigger `rescue(shield)`; the vault only goes ahead if
  the fee reached its minimum (outside rescuers get the cheaper window first),
  the position is not already liquidatable, and the rescue uses at most
  `max_share` of its USDC. It authorizes exactly the Shield call and the USDC
  transfer (`authorize_as_current_contract`). Yield = rescue fees only.
- **Block 4 done**: live on Stellar testnet with the real Blend v2 contracts.
  `scripts/deploy-testnet.sh` deploys test tokens, Blend core, the demo price
  feed, pools A (XLM→USDC) and B (CETES→USDC), the engine, the vault and two
  Shield accounts with open loans. `scripts/demo-crash.sh A|B` drops the
  collateral price by 24 % and runs the rescue (vault or outside rescuer).
  Outside rescuers sign only `accept(shield, rescuer, max_fee)`: amounts move
  every ledger, so the engine pulls the USDC through an allowance the rescuer
  gave it once (`approve`). Addresses: `deployments/testnet.env`.
  - Engine: [CCRQ4FWOQUUTEI4CUGBMMXZVUHJ4T5B5KZALT5DHM3CTHD32DCIRUXM7](https://stellar.expert/explorer/testnet/contract/CCRQ4FWOQUUTEI4CUGBMMXZVUHJ4T5B5KZALT5DHM3CTHD32DCIRUXM7)
  - Vault: [CCKRYGBWUOBHRF2OR5HHCZFITUFPXFS4PTHJSOHFBTI7V2IP2XBF5T5R](https://stellar.expert/explorer/testnet/contract/CCKRYGBWUOBHRF2OR5HHCZFITUFPXFS4PTHJSOHFBTI7V2IP2XBF5T5R)
  - Pool A: [CAAASXYI3MRR45EMJ3NADT6V33U4PKZMYNHVP34XYDWEYQAWN7XA4GAK](https://stellar.expert/explorer/testnet/contract/CAAASXYI3MRR45EMJ3NADT6V33U4PKZMYNHVP34XYDWEYQAWN7XA4GAK)
  - Pool B: [CDMFNYTJZFTXB7W5VGO5BRVY27WWHOY6P7GCSTS6VW3ZPKS6B7ZA6A67](https://stellar.expert/explorer/testnet/contract/CDMFNYTJZFTXB7W5VGO5BRVY27WWHOY6P7GCSTS6VW3ZPKS6B7ZA6A67)
- **Block 5 done**: Reflector + passkey web app.
  - `contracts/price-adapter`: SEP-40 adapter over Reflector testnet (CEX/DEX feed
    for XLM and USDC, FX feed MXN for CETES), 14 → 7 decimals, refuses prices older
    than 15 min, admin demo shock (public, capped at 90 %). 5 tests.
  - Pools A and B redeployed with the adapter as oracle (same Blend core).
    Live rescue with the real Reflector XLM price: health 1.06 → 1.25.
  - `web/`: Vite + TypeScript app. Passkey Kit smart wallet, the user's own Shield,
    deposit / borrow / repay signed with the passkey, rescue market, vault.
    `web/e2e/flow.mjs` runs the whole path in a browser with a virtual passkey.
  - Adapter: [CA5ZOLX2U7XFBUXAA6AVG6ZUXBGUOTKAMFMTKS4TPHJMGVOP34A4THRR](https://stellar.expert/explorer/testnet/contract/CA5ZOLX2U7XFBUXAA6AVG6ZUXBGUOTKAMFMTKS4TPHJMGVOP34A4THRR)
  - Pool A: [CASUOXJMRCOZACAXX4ZWE2DCQAQMXQM7MHMQFSHZTHQRPA6OS3QJ7XAG](https://stellar.expert/explorer/testnet/contract/CASUOXJMRCOZACAXX4ZWE2DCQAQMXQM7MHMQFSHZTHQRPA6OS3QJ7XAG)
  - Pool B: [CCBUSNYECTMKQZKDKB5YWIF6XQRV3OJHWICJTQC26IPJNZ7HRH4FUADR](https://stellar.expert/explorer/testnet/contract/CCBUSNYECTMKQZKDKB5YWIF6XQRV3OJHWICJTQC26IPJNZ7HRH4FUADR)
  - Engine: [CBMRRQNG2WYMWUK2GJFU3NXTI4UGAIBMU4S33R4QLUY3HKQQ5APXB6CC](https://stellar.expert/explorer/testnet/contract/CBMRRQNG2WYMWUK2GJFU3NXTI4UGAIBMU4S33R4QLUY3HKQQ5APXB6CC)
  - Vault: [CAJXKZZGQJ3IKJ32GBCXYOCULZWK6ZCAFU247TBPXW2D63PHR7Y4A5UL](https://stellar.expert/explorer/testnet/contract/CAJXKZZGQJ3IKJ32GBCXYOCULZWK6ZCAFU247TBPXW2D63PHR7Y4A5UL)
- **Block 6 done**: pool C, EquitX xBTC (XLM collateral, xBTC debt).
  - EquitX xAsset contract: the exact code live on mainnet, fetched unchanged
    (`vendor/equitx`, Apache 2.0), redeployed on testnet with a 110 % minimum
    ratio (first without interest, see block 8). It reads XLM and BTC by symbol: `price-adapter` now
    answers `Other(symbol)` through `set_alias` (same Reflector price, same demo shock).
  - `contracts/cdp-shield`: the borrower's CDP held by a Shield (open, add or
    withdraw XLM, borrow, repay; `rescue` for the engine only). 6 tests against
    the real EquitX code.
  - Engine: reads both kinds of Shield (`kind()`: 0 Blend, 1 EquitX). An EquitX
    CDP is seen like a Blend position with collateral factor = 1 ÷ minimum ratio
    and liability factor = 1, so health 1.0 = the EquitX liquidation line and the
    same rescue formula applies. Liquidation cost on EquitX: all the XLM goes to
    the stability pool, i.e. the borrower loses what is above the debt (about 10 %
    at 110 %): fee cap = min(5 %, half of 10 %) = 5 %. 13 engine tests.
  - The vault holds USDC, so pool C is rescued by xBTC holders (outside rescuers).
    Live: XLM −24 %, health 1.065 → 1.250, fee 1.4 %, 0.0028 xBTC repaid for
    1,466 XLM. Same again from the web app ("Rescue with xBTC"): 1.07 → 1.25.
- **Block 7 done**: Rescue Pledges in Trustless Work escrows.
  - A backer (outside rescuer) proves they will rescue: their USDC sits in a
    Trustless Work single-release escrow whose approver, release signer,
    receiver and dispute resolver are the NeverLiq pledge desk
    (`contracts/pledge`). The money can only leave to rescue a loan, or back
    to the backer.
  - `rescue(escrow, shield)`: anyone can call it once the auction fee reached the
    backer's minimum (1 % in the demo since 13 Dec, below the vault's 2 %). The desk approves
    the milestone "rescue a NeverLiq loan", releases the escrow to itself, rescues
    through the engine, and sends the collateral and the unused USDC to the backer.
  - `cancel(escrow)`: the backer opens a dispute, the desk resolves it, all the
    balance goes back to the backer. The escrow pays a 0.3 % fee in both cases
    (on testnet to our admin account; on mainnet it would go to Trustless Work).
  - Trustless Work's own escrow code, already on testnet, is used unchanged:
    escrows are deployed from its code hash. Its repository has no license file,
    so the compiled code is not stored here (`scripts/fetch-vendor.sh` fetches it
    for the tests). 5 tests against that real code.
  - Live: pledge of 500 USDC, XLM −24 %, health 1.09 → 1.25 at 0.65 %; the backer
    received 486 XLM + the unused USDC. Same from the web app ("Rescue with a
    pledge", 1.064 → 1.250). Cancel live: 498.50 USDC back to the backer.
  - Pledge desk: [CCC5BJMK32BMKBTAEADYSALE22L7PPXNX5DWUTTJ6JO6BIIHFUXZ2SPX](https://stellar.expert/explorer/testnet/contract/CCC5BJMK32BMKBTAEADYSALE22L7PPXNX5DWUTTJ6JO6BIIHFUXZ2SPX)
- **Block 8 done**: pools with the settings read on mainnet (12 Dec 2026), `scripts/mainnet-like-pools.sh`.
  - Pool A copies Blend "Fixed v2.1" (XLM 0.75 / 0.75, USDC 0.95 / 0.95): liquidation penalty
    (1 − 0.75 × 0.95) ÷ 2 = 14.4 %, maximum loan 71 %. Pool B copies the Etherfuse pool
    (CETES 0.80 / 0.80): penalty 12 %, maximum loan 76 %.
  - EquitX at 1 % interest a year, as on mainnet. EquitX collects it in XLM before any repayment,
    which blocked the first CDP Shield (found by a test). The Shield now pays it from the
    borrower's collateral and puts the unused XLM back. Limit: under 110 % EquitX refuses that
    withdrawal, so the rescue must happen before (the engine opens at health 1.10 = 121 %).
  - CETES price = MXN rate × 1.2 (accrued interest), in line with the mainnet price.
  - Pool A: [CDLA7O54XX5OI76PFU7WUVIMIVQHYUOF76OJKK73F75OTAK63J546UV2](https://stellar.expert/explorer/testnet/contract/CDLA7O54XX5OI76PFU7WUVIMIVQHYUOF76OJKK73F75OTAK63J546UV2)
  - Pool B: [CCSO6HZAC4I54BBJHXMGJ6ZETVUTPJHNHUV6FC4M66CHVW4EEYNJEZVA](https://stellar.expert/explorer/testnet/contract/CCSO6HZAC4I54BBJHXMGJ6ZETVUTPJHNHUV6FC4M66CHVW4EEYNJEZVA)
  - xBTC (pool C): [CBV26YED6SI4OLEH3WBEEU3PMSULMBSERSBTKT5AKYYEQADCV22CB5V5](https://stellar.expert/explorer/testnet/contract/CBV26YED6SI4OLEH3WBEEU3PMSULMBSERSBTKT5AKYYEQADCV22CB5V5)
- **Block 9 done**: protocol fee, 0.25 % of the debt repaid by a rescue (13 Dec 2026), `scripts/protocol-fee.sh`.
  - The engine asks the Shield for rescuer's part + protocol's part, then splits the collateral in the
    same transaction: rescuer, and `contracts/treasury`. Shields are unchanged.
  - The caps now cover both fees: rescuer's fee ≤ min(5 %, half the liquidation penalty) − 0.25 %.
  - A failed transfer to the treasury never blocks a rescue (tested with an account that cannot hold the asset).
  - Shields that point at an earlier engine: their owner signs `set_engine` ("Update protection" in the app).
  - Live, one rescue per kind of rescuer: Vault (pool B, 185.29 USDC repaid, 10.13 CETES to the treasury),
    xBTC holder (pool C, 1.80 XLM), pledge (pool A, 55.95 USDC repaid, 1.49 XLM).
  - Engine: [CAC4DG4O5UQJVV6CICLZD77YB2TNXDHWICYIH6JEDPS5UHTCDHRC44DW](https://stellar.expert/explorer/testnet/contract/CAC4DG4O5UQJVV6CICLZD77YB2TNXDHWICYIH6JEDPS5UHTCDHRC44DW)
  - Treasury: [CDSM64IO7HBT2LH2MI6Z6RDQSV4NQP5KK5XOB6JKEUVWHKOBHFNFMC6F](https://stellar.expert/explorer/testnet/contract/CDSM64IO7HBT2LH2MI6Z6RDQSV4NQP5KK5XOB6JKEUVWHKOBHFNFMC6F)
  - Vault: [CC77UE252R3CFLNH6KRKPMC6B3MXQ2QV2IACCGHUO65D325M2RZL74K7](https://stellar.expert/explorer/testnet/contract/CC77UE252R3CFLNH6KRKPMC6B3MXQ2QV2IACCGHUO65D325M2RZL74K7)
  - Pledge desk: [CBQZE4LYD3FFCSI3I7DBTNO6NURUW7SD2LEOLLNFCLDQH7KWKUCHI5LB](https://stellar.expert/explorer/testnet/contract/CBQZE4LYD3FFCSI3I7DBTNO6NURUW7SD2LEOLLNFCLDQH7KWKUCHI5LB)
- **Block 10 done**: outside rescuers and the guardian (13 Dec 2026).
  - Rates (`scripts/rescue-rates.sh`, settings only): auction +0.10 % per ledger, pledges from 1 %, Vault from 2 %.
    Why: at 1 % the Vault always came before a 1 % pledge, and a pledge loses money when its fee is
    under the escrow's 0.3 % fee on its whole amount.
  - `robots/guardian.mjs`: opens auctions, uses pledges, then the Vault; 10 tests of its rules.
  - Page "Become a rescuer": passkey wallet or Varial (ex-Freighter); direct rescue (`approve` then `accept`), Vault deposit,
    Trustless Work pledge opened from the browser. Tested live with both wallets (Varial's extension
    simulated, real signatures and transactions): `web/e2e/rescuer.mjs`. "My loan" offers the same two
    wallets on the 3 pools: `web/e2e/loan.mjs`.
  - Network fee: half more than simulated, because the auction fee moves between simulation and ledger
    (one rescue had failed with "insufficient refundable fee").
  - USDC tap: [CB4SZ7NIXKUJ6BPVHNW5UVZKI556V7CPJTNLDKR5XUULRGHEIBBB3ROO](https://stellar.expert/explorer/testnet/contract/CB4SZ7NIXKUJ6BPVHNW5UVZKI556V7CPJTNLDKR5XUULRGHEIBBB3ROO)
- **Block 11 done**: a visitor alone can see a rescue (14 Dec 2026).
  - `contracts/price-drop` (5 tests, no admin) sits between Reflector and the adapter for XLM on pools A and B:
    `drop` is open to anyone, −24 % for 10 minutes, then the live price comes back by itself. Pool C is not affected.
  - `web/src/trial.ts`: the drop, the guardian in the page (rules shared with `robots/decide.mjs`) and a
    neighbour's loan when no loan is at risk. The browser's throwaway fee payer pays; the visitor signs nothing.
  - Limits: pool A only; the page must stay open; one drop at a time for everybody; each rescue by the guardian
    uses a demo pledge or the Vault's USDC.
  - One button for every case: if a drop already runs, or if the loan is too safe to need a rescue, the same button first
    borrows up to health 1.40 at the live price (one signature).
  - Tested on the built site with no key of ours: `web/e2e/jury.mjs`.
  - Price drop: [CARVT7ZJ6G3GKNCAA3P3JX7WQ6GUFW4242PLFDNW6AWJVIEFQ37QKSTD](https://stellar.expert/explorer/testnet/contract/CARVT7ZJ6G3GKNCAA3P3JX7WQ6GUFW4242PLFDNW6AWJVIEFQ37QKSTD)
  - The guardian stays awake: `--for <minutes>` and shifts of 5 hours on GitHub instead of a round every 5 minutes
    (timer still off). Live test: a 1-minute shift finished the rescue before it ended, health 1.056 → 1.250 at 2.10 %,
    [transaction](https://stellar.expert/explorer/testnet/tx/f629de83e5b731ef9857fce29ee74cc36d639567545201ddaab253b300290fce).
