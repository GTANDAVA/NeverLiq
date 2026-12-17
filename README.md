# NeverLiq

**Your loan survives the night.** NeverLiq saves Stellar loans before they are liquidated: rescuers compete to repay a small
part of the debt, and the borrower pays a few percent instead of a 10 to 14 % penalty.

![A loan rescued while its owner did nothing](docs/img/rescued.png)

Stellar testnet · Build Your Bridge hackathon, track **DeFi & Savings** · Ecosystem tools: **Reflector**, **Trustless Work**, **Passkey Kit**

**Live demo: [never-liq.vercel.app](https://never-liq.vercel.app/)** · **Video (90 s): [youtu.be/2B9MEKfsCtM](https://youtu.be/2B9MEKfsCtM)**

## For judges: 3 minutes, nothing to install

1. Open [**My loan**](https://never-liq.vercel.app/#loan/A) and create a passkey wallet (Face ID, fingerprint or PIN; no seed phrase), or connect Varial (ex-Freighter) on Testnet.
2. Create your Shield, deposit the free test XLM, then **Borrow to health 1.40**.
3. Under **Sleep test**, press **Simulate a price drop**. XLM falls by 24 %, on-chain. Keep the page open and touch nothing.
4. In one or two minutes your loan is rescued: health back to 1.25, with the link to the transaction.
5. Other side of the market: **Become a rescuer**, and save someone's loan for a reward.
6. Or earn while you sleep: on the same page, take the free test USDC, then **Lock in the Vault** (shared pot, steps in at 2 %) or **Lock a pledge** (your own Trustless Work escrow, from 1 %).

Everything runs on testnet with test tokens, and you need no key of ours.

## The problem

Elif borrows dollars against her XLM and goes to sleep. XLM falls. When her loan's health goes under 1.00, anyone can
liquidate it and take part of her collateral at a discount. On the settings of Blend's main pool, that discount is about **14 %**.

- **It happens.** Between December 2023 and December 2026, XLM lost 24 % or more within 24 hours **five times** (Binance XLM/USDT, hourly prices), the worst being 58 % on 10 October 2025.
- **It matters.** On 14 December 2026, Blend v2 held $55 M, with $13.7 M borrowed ([DefiLlama](https://defillama.com/protocol/blend-pools-v2)).
- **An alert is not enough.** It wakes you up. It does not repay your debt at 3 am.

## How it works

```mermaid
flowchart LR
    B[Borrower] -->|owns| S[Shield<br/>their own contract]
    S -->|borrows, repays| P[(Blend or EquitX)]
    O[Reflector prices] --> E
    E[Rescue engine<br/>reverse auction] -->|may only rescue| S
    R[Anyone] --> E
    T[Pledges<br/>Trustless Work escrows] --> E
    V[Rescue Vault] --> E
```

1. The loan is opened through a **Shield**, a small contract the borrower owns. They keep full control; the engine has one right: rescue.
2. Under health 1.10, anyone can open a **reverse auction**. The reward starts at 0 % and rises by 0.10 % every ledger (about 5 seconds).
3. The **first rescuer to accept wins**, so the borrower pays the lowest reward somebody wanted. If no one comes, locked money does: pledges from 1 %, the Rescue Vault at 2 %.
4. In a **single transaction**, the rescuer repays part of the debt, receives the same value of collateral plus the reward, and the loan is back at health 1.25. If it is not, everything is cancelled.

## Who pays, who earns

Only a rescued borrower pays, and only on the part of the debt that was repaid.

| | Rate | Goes to |
|---|---|---|
| Rescue reward | from 0 %; pledges from 1 %, the Vault at 2 % | the rescuer: anyone, a pledge backer, or the Vault's depositors |
| Protocol fee | 0.25 %, a constant nobody can raise on a deployed engine | NeverLiq |
| **Total** | **usually 1.25 to 2.25 %, never more than 5 %** | instead of 10 to 14 % |

Example: a rescue that repays $350 costs about $8 with the Vault. A 14.4 % penalty on the same $350 is $50.

## Proof on testnet

On 13 and 14 December 2026, the engine made **29 rescues on 11 loans**: every one ended at health 1.25.
They are our own tests: we triggered the price drops and played most of the rescuers.

| What happened | Reward | Transaction |
|---|---|---|
| A new visitor's loan, rescued by a pledge while the page was left alone | 1.10 % | [2d42a311…](https://stellar.expert/explorer/testnet/tx/2d42a3118443ee4d0821a2fa46a138aee652c9f05813a86a1e2bd1e2d3cafee6) |
| Tokenized Mexican bonds (CETES), found and rescued by the guardian robot | 1.10 % | [61f9786a…](https://stellar.expert/explorer/testnet/tx/61f9786aa887c907626130a15d296098a5e4037099c0564b0479fc205b2d9b60) |
| XLM loan, rescued by the Vault through the robot | 2.10 % | [f629de83…](https://stellar.expert/explorer/testnet/tx/f629de83e5b731ef9857fce29ee74cc36d639567545201ddaab253b300290fce) |
| Synthetic Bitcoin debt on EquitX, rescued by an xBTC holder | 1.20 % | [b615139f…](https://stellar.expert/explorer/testnet/tx/b615139f8b2bad34621ba6db9d5f5faa6b5413c645d48572752b96ff0d02440b) |
| A person rescuing from the browser with the Varial wallet | 2.90 % | [073a2259…](https://stellar.expert/explorer/testnet/tx/073a2259ad9b6824b0bd97537db8c1bdfd4d2450aa2bd26d9910fcb811102b9b) |
| A person's own pledge, used by the robot: +0.45 USDC net for them | 1.20 % | [d901e4ca…](https://stellar.expert/explorer/testnet/tx/d901e4ca9df0da0b92fe59ca3e5a06443766d300df1042cd25d98ac7adca70ae) |

Contracts: [engine](https://stellar.expert/explorer/testnet/contract/CAC4DG4O5UQJVV6CICLZD77YB2TNXDHWICYIH6JEDPS5UHTCDHRC44DW) ·
[Rescue Vault](https://stellar.expert/explorer/testnet/contract/CC77UE252R3CFLNH6KRKPMC6B3MXQ2QV2IACCGHUO65D325M2RZL74K7) ·
[pledge desk](https://stellar.expert/explorer/testnet/contract/CBQZE4LYD3FFCSI3I7DBTNO6NURUW7SD2LEOLLNFCLDQH7KWKUCHI5LB) ·
all the others in [`deployments/testnet.env`](deployments/testnet.env).

## Stellar tools we used

| Tool | What it does here |
|---|---|
| **[Reflector](https://reflector.network)** (SEP-40) | live XLM, BTC, USDC and MXN prices behind every health and every rescue; prices older than 15 minutes are refused |
| **[Trustless Work](https://www.trustlesswork.com)** | each pledge is a real escrow. Our contract is its approver: the money leaves only for a rescue, or back to the backer |
| **[Passkey Kit](https://github.com/stellar/passkey-kit)** | a Stellar smart wallet unlocked by Face ID, fingerprint or PIN, to borrow and to rescue |
| **[Blend v2](https://blend.capital)** and **[EquitX](https://stellar.expert/explorer/public/contract/CDXPUKGX5UFCEV77EVK6ZUG5GLSKZHIGSN6Z75TZOFAYKPZ62Y4K5FFD)** | the real contracts, unmodified, redeployed on testnet with settings read on mainnet |
| Soroban (Rust), Stellar CLI, Stellar SDK, Varial, Etherfuse CETES (test copy) | contracts, scripts, web app, second wallet, bond collateral |

## Run it

The web app talks to the live testnet contracts. It needs Node 22 or newer, and no key.

```
cd web && npm install && npm run dev -- --port 5179     # http://localhost:5179
```

The contracts need Rust and the [Stellar CLI](https://developers.stellar.org/docs/tools/cli).

```
bash scripts/fetch-vendor.sh       # once: the Trustless Work escrow code, read from testnet
cargo test                         # 63 tests, against the real Blend and EquitX code
(cd robots && npm ci && npm test)  # 17 tests of the guardian and price robots
```

Deploy your own copy, run the robots, see every page in detail: [`docs/GUIDE.md`](docs/GUIDE.md).
Design and progress: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Real and simulated

| Real | Simulated for the demo |
|---|---|
| Blend v2, EquitX and Trustless Work code | The tokens are test tokens, without value |
| Reflector prices, read live | The 24 % drop: a public testnet contract that lowers XLM for 10 minutes |
| Every signature, rescue and fee on-chain | The liquidity of the pools, and most rescuers, are ours |

**Limits we know**

- A rescue needs time and a fresh price. If the price jumps straight below 1.00, the loan can still be liquidated.
- The guardian robot works only while it runs, and the locked USDC can run out.
- The Vault holds USDC only: EquitX loans depend on outside xBTC holders.
- On testnet, an admin can change the demo price and some settings. Mainnet would read Reflector directly.
- No audit yet. Do not use it with real money.

## What is next

1. An audit, then mainnet with small limits.
2. The Vault sells the collateral it receives back to USDC after each rescue.
3. "Protected by NeverLiq" inside wallets and lending apps. Not discussed with partners yet.
4. Loans on tokenized stocks: our NVDA price robot already runs on testnet.

## How it was built

By one person, from 9 December 2026 (first commit), with the help of an AI assistant (Claude Code) to write the code and the
documentation.

NeverLiq's code is under the [MIT licence](LICENSE). Third-party code keeps its own: `vendor/blend` (MIT), `vendor/equitx` (Apache 2.0); the Trustless Work code is downloaded, not copied.
