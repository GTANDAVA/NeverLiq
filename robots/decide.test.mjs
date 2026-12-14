import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "./decide.mjs";

const usdc = (n) => BigInt(Math.round(n * 1e7));
const pc = (n) => BigInt(Math.round(n * 1e5));
const pledge = (escrow, amount, min = 1) => ({ escrow, minFee: pc(min), amount: usdc(amount), capacity: usdc(amount * 0.997) });
const rules = { trigger: 11_000_000n, vaultMin: pc(2), vaultShare: 5_000_000n, vaultCash: usdc(2600), pledges: [pledge("big", 250), pledge("small", 100)] };
const loan = (fee, debt, o = {}) => ({ hf: 10_640_000n, auction: true, debtIsUsdc: true, quote: { fee: pc(fee), debt_repaid: usdc(debt) }, ...o });

test("a safe loan is left alone", () => assert.equal(decide({ hf: 14_000_000n, auction: false }, rules).do, "nothing"));
test("no fresh price: nothing is done", () => assert.equal(decide({ hf: undefined, auction: false }, rules).do, "nothing"));
test("a loan at risk: the auction opens", () => assert.equal(decide({ hf: 10_990_000n, auction: false }, rules).do, "open"));
test("exactly at the trigger: still safe, like the contract", () => assert.equal(decide({ hf: 11_000_000n, auction: false }, rules).do, "nothing"));
test("recovered on its own: the auction closes", () => assert.equal(decide(loan(0.5, 80, { hf: 12_000_000n }), rules).do, "cancel"));
test("outside rescuers come first: it waits under 1 %", () => assert.equal(decide(loan(0.9, 80), rules).do, "wait"));
test("at 1 % the smallest pledge that covers it is used", () => {
  const d = decide(loan(1, 80), rules);
  assert.deepEqual([d.do, d.escrow], ["pledge", "small"]);
  assert.equal(decide(loan(1, 180), rules).escrow, "big");
});
test("a pledge is never used at a loss (Trustless Work takes 0.3 % of the whole escrow)", () => {
  const only500 = { ...rules, pledges: [pledge("p500", 500)] };
  assert.equal(decide(loan(1, 56), only500).do, "wait"); // earns 0.56, costs 1.50
  assert.equal(decide(loan(2, 56), only500).do, "vault"); // 1.12 < 1.50: the Vault does it
  assert.equal(decide(loan(1, 350), only500).do, "pledge"); // 3.50 > 1.50
});
test("at 2 % the Vault is the last resort, within half of its USDC", () => {
  assert.equal(decide(loan(2, 800), rules).do, "vault");
  assert.equal(decide(loan(2, 1400), rules).outside, true);
});
test("xBTC loans need an outside rescuer", () => assert.equal(decide(loan(3, 1, { debtIsUsdc: false }), rules).outside, true));
