// NeverLiq price robot: brings a stock price on-chain for the upcoming stock pools (NVDA/USDC first).
//   node robots/price-robot.mjs              one price, sent to the feed
//   node robots/price-robot.mjs --every 300  every 5 minutes until stopped
//   node robots/price-robot.mjs --dry        read and check only, send nothing
// It reads the public quotes (Yahoo while New York is open, the Hyperliquid oracle 24/7), refuses
// stale or disagreeing prices, then calls set_symbol_price on the NVDA price feed (NVDA_FEED in
// deployments/testnet.env). Lending pools read it through SEP-40 lastprice(Other("NVDA")).
// The robot signs with its own key, the feed's only admin:
//   - on GitHub Actions: the NL_PRICE_ROBOT_SECRET secret;
//   - on a PC: the CLI identity PRICE_ROBOT_ID (default nl-price-robot).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pickPrice, toDollars } from "./sources.mjs";
import { sendPrice } from "./send.mjs";

const args = process.argv.slice(2);
const every = Number(args[args.indexOf("--every") + 1]) || 0;
const TICKER = process.env.TICKER ?? "NVDA";
const env = Object.fromEntries(
  readFileSync(new URL("../deployments/testnet.env", import.meta.url), "utf8")
    .split("\n").map((l) => l.trim().match(/^([A-Z_0-9]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]),
);
const FEED = process.env.NVDA_FEED || env.NVDA_FEED;

const log = (s) => console.log(`${new Date().toISOString()} ${s}`);

function robotSecret() {
  if (process.env.NL_PRICE_ROBOT_SECRET) return process.env.NL_PRICE_ROBOT_SECRET.trim();
  if (process.env.CI) return undefined; // on GitHub without the secret: read and check only
  const id = process.env.PRICE_ROBOT_ID ?? "nl-price-robot";
  return execFileSync("stellar", ["keys", "show", id], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

let dry = args.includes("--dry");
let secret;
if (!dry) {
  if (!FEED) throw new Error("NVDA_FEED is missing from deployments/testnet.env (bash scripts/deploy-stock-feed.sh)");
  secret = robotSecret();
  if (!secret) {
    log("NL_PRICE_ROBOT_SECRET is not set: reading and checking only");
    dry = true;
  }
}

async function once() {
  try {
    const p = await pickPrice(fetch, { ticker: TICKER });
    const what = `${TICKER} $${toDollars(p.price)} (${p.source}${p.checkedWith ? `, checked with ${p.checkedWith}` : ""})`;
    if (dry) return log(`${what}: not sent (dry run)`);
    const hash = await sendPrice({ secret, feed: FEED, symbol: TICKER, price: p.price });
    log(`${what}: sent to ${FEED.slice(0, 5)}… in ${hash.slice(0, 8)}…`);
  } catch (e) {
    log(`nothing sent: ${e?.message ?? e}`);
    process.exitCode = 1;
  }
}

await once();
if (every > 0) setInterval(once, every * 1000);
