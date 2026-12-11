// Stock price sources for the NeverLiq price robot. No dependencies, no network in tests
// (every function takes a `fetch`), amounts as bigint with 7 decimals like the on-chain feed.

export const DECIMALS = 7;
const UNIT = 10n ** BigInt(DECIMALS);
const MAX_AGE_S = 30 * 60; // a market quote older than 30 min is refused
const MAX_GAP_BPS = 300n; // two sources more than 3 % apart: nothing is sent
const BOUNDS = { min: 1n, max: 10_000n }; // dollars, a last local check

/** "181.25" -> 1812500000n, without going through floating point. */
export function toUnits(text) {
  const s = String(text).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`unreadable price: ${s}`);
  const [int, frac = ""] = s.split(".");
  return BigInt(int) * UNIT + BigInt((frac + "0".repeat(DECIMALS)).slice(0, DECIMALS));
}

export const toDollars = (u) => `${u / UNIT}.${(u % UNIT).toString().padStart(DECIMALS, "0").slice(0, 4)}`;

function inBounds(u) {
  if (u < BOUNDS.min * UNIT || u > BOUNDS.max * UNIT) throw new Error(`price out of bounds: $${toDollars(u)}`);
  return u;
}

/** New York session open (Mon-Fri, 9:30-16:00 New York time)? */
export function marketOpen(date = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((x) => [x.type, x.value]),
  );
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  const m = Number(p.hour) * 60 + Number(p.minute);
  return m >= 9 * 60 + 30 && m < 16 * 60;
}

/** Hyperliquid oracle price (not the traded price) of a stock market such as xyz:NVDA, 24/7. */
export async function readHyperliquid(fetchFn, market = "xyz:NVDA") {
  const dex = market.includes(":") ? market.split(":")[0] : "";
  const r = await fetchFn("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs", dex }),
  });
  if (!r.ok) throw new Error(`Hyperliquid HTTP ${r.status}`);
  const [meta, ctxs] = await r.json();
  const i = meta.universe.findIndex((a) => a.name === market || a.name === market.split(":").pop());
  if (i < 0 || ctxs[i]?.oraclePx == null) throw new Error(`no oracle price for ${market}`);
  return { source: "hyperliquid", price: inBounds(toUnits(ctxs[i].oraclePx)) };
}

/** Yahoo Finance last trade (public chart endpoint, no key). Refused when stale or in the wrong currency. */
export async function readYahoo(fetchFn, ticker = "NVDA", now = new Date()) {
  if (!/^[A-Z]{1,6}$/.test(ticker)) throw new Error(`invalid ticker: ${ticker}`);
  const r = await fetchFn(`https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1m&range=1d`, {
    headers: { "user-agent": "Mozilla/5.0 (NeverLiq price robot)", accept: "application/json" },
  });
  if (!r.ok) throw new Error(`Yahoo HTTP ${r.status}`);
  const meta = (await r.json())?.chart?.result?.[0]?.meta;
  if (!(meta?.regularMarketPrice > 0) || !(meta?.regularMarketTime > 0)) throw new Error("empty Yahoo quote");
  if (meta.symbol && meta.symbol !== ticker) throw new Error(`wrong ticker: ${meta.symbol}`);
  if (meta.currency && meta.currency !== "USD") throw new Error(`wrong currency: ${meta.currency}`);
  const age = Math.floor(now.getTime() / 1000) - meta.regularMarketTime;
  if (age > MAX_AGE_S) throw new Error(`stale Yahoo quote (${Math.round(age / 60)} min)`);
  return { source: "yahoo", price: inBounds(toUnits(String(meta.regularMarketPrice))) };
}

/**
 * The price to send, or an error. Market open: Yahoo (the exchange) checked against Hyperliquid.
 * Market closed: Hyperliquid alone (it keeps trading). Never a price the two sources disagree on.
 */
export async function pickPrice(fetchFn, { ticker = "NVDA", market = `xyz:${ticker}`, now = new Date() } = {}) {
  const [hl, yh] = await Promise.allSettled([
    readHyperliquid(fetchFn, market),
    marketOpen(now) ? readYahoo(fetchFn, ticker, now) : Promise.reject(new Error("market closed")),
  ]);
  const a = hl.status === "fulfilled" ? hl.value : undefined;
  const b = yh.status === "fulfilled" ? yh.value : undefined;
  if (a && b) {
    const gap = ((a.price > b.price ? a.price - b.price : b.price - a.price) * 10_000n) / b.price;
    if (gap > MAX_GAP_BPS) throw new Error(`sources disagree: Yahoo $${toDollars(b.price)} vs Hyperliquid $${toDollars(a.price)}`);
    return { ...b, checkedWith: "hyperliquid" };
  }
  if (b) return b; // the exchange itself, even if Hyperliquid is down
  if (a) return a;
  throw new Error(`no price: ${hl.reason?.message}; ${yh.reason?.message}`);
}
