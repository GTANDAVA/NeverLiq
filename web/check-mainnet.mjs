// Are our testnet pools still set like the real mainnet pools?
//   npm run check:mainnet             read only: lists every difference, exit code 1 if any
//   npm run check:mainnet -- --fix    also corrects the CETES price factor on our testnet oracle
//                                     (signed by the local stellar CLI key ADMIN_KEY, default greg)
// Pool settings are never changed here: Blend imposes a 7-day delay on an active pool,
// so a difference means new pools (scripts/mainnet-like-pools.sh, settings to update first).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { contract, Networks } from "@stellar/stellar-sdk";
import { blendRates, toApy } from "./src/yields.ts";

const NL = Object.fromEntries(
  readFileSync(new URL("../deployments/testnet.env", import.meta.url), "utf8")
    .split(/\r?\n/).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const MAIN = { rpcUrl: "https://mainnet.sorobanrpc.com", networkPassphrase: Networks.PUBLIC };
const TEST = { rpcUrl: "https://soroban-testnet.stellar.org", networkPassphrase: Networks.TESTNET };
const REAL = {
  A: "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO", // Blend "Fixed v2.1"
  B: "CDMAVJPFXPADND3YRL4BSM3AKZWCTFMX27GLLXCML3PD62HEQS5FPVAI", // Etherfuse pool
  XBTC: "CDXPUKGX5UFCEV77EVK6ZUG5GLSKZHIGSN6Z75TZOFAYKPZ62Y4K5FFD",
  XLM: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
  USDC: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
  CETES: "CAL6ER2TI6CTRAY6BFXWNWA7WTYXUXTQCHUBCIBU5O6KM3HJFG6Z6VXV",
};
const CETES_TOLERANCE = 0.005; // 0.5 %

const clients = new Map();
async function read(net, id, fn, args = {}) {
  if (!clients.has(id)) clients.set(id, await contract.Client.from({ contractId: id, ...net }));
  const { result } = await clients.get(id)[fn](args);
  return result && typeof result === "object" && "isOk" in result ? result.unwrap() : result;
}

let gaps = 0;
const line = (name, ours, real, same = String(ours) === String(real)) => {
  if (!same) gaps++;
  console.log(`  ${same ? "ok  " : "DIFF"} ${name.padEnd(26)} ours ${String(ours).padEnd(10)} mainnet ${real}`);
};
const SETTINGS = ["c_factor", "l_factor", "util", "max_util", "r_base", "r_one", "r_two", "r_three", "reactivity"];
const usd = async (net, oracle, asset) => {
  const [p, dec] = await Promise.all([
    read(net, oracle, "lastprice", { asset: { tag: "Stellar", values: [asset] } }),
    read(net, oracle, "decimals"),
  ]);
  return Number(p.price) / 10 ** Number(dec);
};

let etherfuseOracle;
for (const [key, coll] of [["A", "XLM"], ["B", "CETES"]]) {
  const ours = NL[`POOL_${key}`], real = REAL[key];
  const [co, cr] = await Promise.all([read(TEST, ours, "get_config"), read(MAIN, real, "get_config")]);
  if (key === "B") etherfuseOracle = cr.oracle;
  console.log(`\nPool ${key}: ${coll} -> USDC${Number(cr.status) > 1 ? `   (note: mainnet pool is not open to new loans, status ${cr.status})` : ""}`);
  line("backstop share", co.bstop_rate, cr.bstop_rate);
  for (const asset of [coll, "USDC"]) {
    const [o, r] = await Promise.all([
      read(TEST, ours, "get_reserve", { asset: NL[asset] }),
      read(MAIN, real, "get_reserve", { asset: REAL[asset] }),
    ]);
    for (const s of SETTINGS) {
      // Known and accepted: our two pools share one USDC setting (0.90); the Etherfuse pool allows 0.95.
      if (key === "B" && asset === "USDC" && s === "max_util" && Number(o.config[s]) === 9000000 && Number(r.config[s]) === 9500000)
        console.log("  known USDC max_util              ours 9000000    mainnet 9500000");
      else line(`${asset} ${s}`, o.config[s], r.config[s]);
    }
    if (asset === "USDC") {
      const show = (x, c) => { const q = blendRates(x.config, x.data, Number(c.bstop_rate)); return `${(toApy(q.borrowApr) * 100).toFixed(2)} % at ${(q.util * 100).toFixed(0)} % usage`; };
      console.log(`  info APY borrow: ours ${show(o, co)}, mainnet ${show(r, cr)} (depends on usage, not a setting)`);
    }
  }
}

console.log("\nPool C: EquitX xBTC");
for (const fn of ["minimum_collateralization_ratio", "get_interest_rate"]) line(fn.slice(0, 26), await read(TEST, NL.XBTC, fn), await read(MAIN, REAL.XBTC, fn));

console.log("\nCETES price");
const [route, live, real] = await Promise.all([
  read(TEST, NL.ORACLE_ID, "route", { asset: NL.CETES }),
  read(TEST, NL.ORACLE_ID, "reflector_price", { asset: NL.CETES }), // before any demo shock
  usd(MAIN, etherfuseOracle, REAL.CETES),
]);
const ours = Number(live.price) / 1e7;
const gap = ours / real - 1;
const cetesOk = Math.abs(gap) <= CETES_TOLERANCE;
line("CETES in dollars", ours.toFixed(5), `${real.toFixed(5)} (gap ${(gap * 100).toFixed(2)} %)`, cetesOk);
if (!cetesOk) {
  const factor = Math.round(((Number(route.factor) * real) / ours) / 1000) * 1000; // 4 decimals
  if (!(factor > 1.0e7 && factor < 1.5e7)) throw new Error(`Unexpected CETES factor ${factor / 1e7}: nothing changed, check the prices`);
  if (process.argv.includes("--fix")) {
    execFileSync("stellar", ["contract", "invoke", "--id", NL.ORACLE_ID, "--source-account", process.env.ADMIN_KEY ?? "greg", "--network", "testnet", "--send", "yes", "--",
      "set_route", "--asset", NL.CETES, "--oracle", route.oracle, "--symbol", String(route.symbol), "--factor", String(factor)], { stdio: ["ignore", "ignore", "inherit"] });
    console.log(`  fixed: factor ${Number(route.factor) / 1e7} -> ${factor / 1e7}`);
    gaps--;
  } else console.log(`  to correct it (factor ${factor / 1e7}): npm run check:mainnet -- --fix`);
}

console.log(gaps ? `\n${gaps} difference(s) with mainnet.` : "\nNo new difference with mainnet.");
process.exitCode = gaps ? 1 : 0;
