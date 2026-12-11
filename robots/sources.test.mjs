// node --test robots/sources.test.mjs   (no network: a fake fetch answers)
import { test } from "node:test";
import assert from "node:assert/strict";
import { toUnits, toDollars, marketOpen, pickPrice } from "./sources.mjs";

const OPEN = new Date("2026-12-10T16:00:00Z"); // Thursday 11:00 in New York
const CLOSED = new Date("2026-12-12T16:00:00Z"); // Saturday

function fakeFetch({ hl, yahoo, yahooAge = 60, now = OPEN }) {
  return async (url) => {
    if (String(url).includes("hyperliquid")) {
      if (hl === undefined) return { ok: false, status: 503 };
      return { ok: true, json: async () => [{ universe: [{ name: "xyz:AAPL" }, { name: "xyz:NVDA" }] }, [{ oraclePx: "1" }, { oraclePx: hl }]] };
    }
    if (yahoo === undefined) return { ok: false, status: 429 };
    const t = Math.floor(now.getTime() / 1000) - yahooAge;
    return { ok: true, json: async () => ({ chart: { result: [{ meta: { symbol: "NVDA", currency: "USD", regularMarketPrice: yahoo, regularMarketTime: t } }] } }) };
  };
}

test("prices are exact 7-decimal integers", () => {
  assert.equal(toUnits("181.25"), 1_812_500_000n);
  assert.equal(toUnits("0.1"), 1_000_000n);
  assert.equal(toDollars(1_812_500_000n), "181.2500");
  assert.throws(() => toUnits("1e3"));
});

test("New York session", () => {
  assert.equal(marketOpen(OPEN), true);
  assert.equal(marketOpen(CLOSED), false);
  assert.equal(marketOpen(new Date("2026-12-10T22:00:00Z")), false); // 17:00 New York
});

test("market open: Yahoo checked against Hyperliquid", async () => {
  const p = await pickPrice(fakeFetch({ hl: "181.10", yahoo: 181.25 }), { now: OPEN });
  assert.equal(p.source, "yahoo");
  assert.equal(p.checkedWith, "hyperliquid");
  assert.equal(p.price, 1_812_500_000n);
});

test("sources more than 3 % apart: nothing is sent", async () => {
  await assert.rejects(pickPrice(fakeFetch({ hl: "170", yahoo: 181.25 }), { now: OPEN }), /disagree/);
});

test("market closed: Hyperliquid alone", async () => {
  const p = await pickPrice(fakeFetch({ hl: "182.4", yahoo: 181.25, now: CLOSED }), { now: CLOSED });
  assert.equal(p.source, "hyperliquid");
  assert.equal(p.price, 1_824_000_000n);
});

test("a stale Yahoo quote is never used", async () => {
  await assert.rejects(pickPrice(fakeFetch({ yahoo: 181.25, yahooAge: 3600 }), { now: OPEN }), /stale/);
});

test("absurd price refused", async () => {
  await assert.rejects(pickPrice(fakeFetch({ hl: "0.5", now: CLOSED }), { now: CLOSED }), /out of bounds/);
});
