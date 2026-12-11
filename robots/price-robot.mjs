// NeverLiq price robot: brings a stock price on-chain for the upcoming stock pools (NVDA/USDC first).
//   node robots/price-robot.mjs              one price, sent to the feed
//   node robots/price-robot.mjs --every 300  every 5 minutes until stopped
//   node robots/price-robot.mjs --dry        read and check only, send nothing
// It reads the public quotes (Yahoo while New York is open, the Hyperliquid oracle 24/7), refuses
// stale or disagreeing prices, then calls set_symbol_price on the NVDA price feed with the CLI identity
// PRICE_ROBOT_ID (default greg, the feed's admin). Lending pools read it through SEP-40 lastprice(Other("NVDA")).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pickPrice, toDollars } from "./sources.mjs";

const args = process.argv.slice(2);
const every = Number(args[args.indexOf("--every") + 1]) || 0;
const dry = args.includes("--dry");
const TICKER = process.env.TICKER ?? "NVDA";
const ID = process.env.PRICE_ROBOT_ID ?? "greg";
const env = Object.fromEntries(
  readFileSync(new URL("../deployments/testnet.env", import.meta.url), "utf8")
    .split("\n").map((l) => l.trim().match(/^([A-Z_0-9]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]),
);
const FEED = env.NVDA_FEED;
if (!FEED && !dry) throw new Error("NVDA_FEED is missing from deployments/testnet.env (bash scripts/deploy-stock-feed.sh)");

const log = (s) => console.log(`${new Date().toISOString()} ${s}`);

async function once() {
  try {
    const p = await pickPrice(fetch, { ticker: TICKER });
    const what = `${TICKER} $${toDollars(p.price)} (${p.source}${p.checkedWith ? `, checked with ${p.checkedWith}` : ""})`;
    if (dry) return log(`${what}: dry run, not sent`);
    execFileSync("stellar", [
      "contract", "invoke", "--id", FEED, "--source-account", ID, "--network", "testnet", "--send", "yes", "--",
      "set_symbol_price", "--symbol", TICKER, "--price", p.price.toString(),
    ], { stdio: ["ignore", "ignore", "pipe"] });
    log(`${what}: sent to ${FEED.slice(0, 5)}…`);
  } catch (e) {
    log(`nothing sent: ${String(e.stderr ?? e.message ?? e).trim().split("\n").pop()}`);
    process.exitCode = 1;
  }
}

await once();
if (every > 0) setInterval(once, every * 1000);
