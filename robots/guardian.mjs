// NeverLiq guardian: watches the protected loans day and night, so nobody has to be awake.
//   node robots/guardian.mjs               one round: opens the auctions needed, stays until they are settled, stops
//   node robots/guardian.mjs --watch       keeps watching (a check every 10 s) until stopped
//   node robots/guardian.mjs --for 300     the same for 300 minutes: a shift, then the next one takes over
//   node robots/guardian.mjs --dry         reads and says what it would do, sends nothing
//
// For each loan at risk: open the auction, leave outside rescuers the first chance, then use the locked
// money: a pledge (Trustless Work escrow) from the backer's minimum, the Rescue Vault as the last resort.
//
// The guardian has no power and no money of its own: every function it calls is open to anyone, and the
// contracts check the health, the fee and the limits. So its key is a throwaway testnet account, created at
// each start and only used to pay network fees. Nothing to steal, no secret to store.
import { readFileSync, writeFileSync } from "node:fs";
import { Account, Contract, Keypair, TransactionBuilder, nativeToScVal, rpc, scValToNative, Address } from "@stellar/stellar-sdk";
import { decide } from "./decide.mjs";

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const shift = args.includes("--for") ? Number(args[args.indexOf("--for") + 1]) * 60_000 : undefined;
if (shift !== undefined && !(shift > 0)) { console.error("--for needs a number of minutes"); process.exit(1); }
const watch = args.includes("--watch") || shift !== undefined;
const EVERY = 10_000; // between two checks when all is calm
const FAST = 4_000; // while an auction is open
const ROUND_MAX = 6 * 60_000; // one round never lasts longer

const NL = Object.fromEntries(
  readFileSync(new URL("../deployments/testnet.env", import.meta.url), "utf8")
    .split("\n").map((l) => l.trim().match(/^([A-Z_0-9]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]),
);
const RPC_URL = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = "Test SDF Network ; September 2015";
const server = new rpc.Server(RPC_URL);
const log = (s) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (id) => `${id.slice(0, 5)}…${id.slice(-4)}`;
const pct = (v) => `${(Number(v) / 1e5).toFixed(2)} %`;
const addr = (a) => nativeToScVal(Address.fromString(a));
const reason = (e) => `${String(e?.message ?? e).slice(0, 140)}${e?.cause?.code ? ` (${e.cause.code})` : ""}`;

/**
 * Every network request goes through here. While an auction runs the fee rises every 5 s, so a request that
 * hangs costs the borrower money: give up after 6 s and ask again, 4 times.
 */
async function net(request) {
  for (let attempt = 1; ; attempt++) {
    let timer;
    try {
      return await Promise.race([
        request(),
        new Promise((_, no) => { timer = setTimeout(() => no(new Error("no answer in 6 s")), 6000); }),
      ]);
    } catch (e) {
      if (attempt === 4) throw e;
      await sleep(400 * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------- chain

const reader = new Account(Keypair.random().publicKey(), "0");
const call = (source, id, fn, scArgs) =>
  new TransactionBuilder(source, { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(id).call(fn, ...scArgs)).setTimeout(60).build();

async function read(id, fn, ...scArgs) {
  const r = await net(() => server.simulateTransaction(call(reader, id, fn, scArgs)));
  if (rpc.Api.isSimulationError(r)) throw new Error(r.error.split("\n")[0]);
  return r.result ? scValToNative(r.result.retval) : undefined;
}

/** The contract said no (stale price, no position…): no value. A network problem is not an answer. */
const refused = (e) => { if (/HostError/.test(String(e?.message))) return undefined; throw e; };

let key;
async function feeAccount() {
  if (!key) {
    key = Keypair.random();
    const r = await fetch(`https://friendbot.stellar.org/?addr=${key.publicKey()}`, { signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
    if (!r?.ok) { key = undefined; throw new Error("friendbot did not answer"); }
    log(`fee account ${short(key.publicKey())} created for this run`);
  }
  return key;
}

async function send(id, fn, ...scArgs) {
  await feeAccount();
  const account = await net(() => server.getAccount(key.publicKey()));
  const draft = call(account, id, fn, scArgs);
  const sim = await net(() => server.simulateTransaction(draft));
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error.split("\n")[0]);
  // Half more than simulated: the auction fee moves before the ledger closes. The unused refundable part comes back.
  sim.minResourceFee = ((BigInt(sim.minResourceFee) * 3n) / 2n).toString();
  sim.transactionData.setResourceFee(sim.minResourceFee);
  const tx = rpc.assembleTransaction(draft, sim).build();
  tx.sign(key);
  const sent = await net(() => server.sendTransaction(tx)); // the same signed transaction: sending it twice is harmless
  if (sent.status === "ERROR") throw new Error("refused by the network");
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const got = await net(() => server.getTransaction(sent.hash));
    if (got.status === "SUCCESS") return { hash: sent.hash, value: got.returnValue && scValToNative(got.returnValue) };
    if (got.status === "FAILED") throw new Error(`transaction failed: ${sent.hash}`);
  }
  throw new Error(`not confirmed after 30 s: ${sent.hash}`);
}

// ---------------------------------------------------------------- which loans to watch

// Every borrow on the pools is public: the guardian finds the Shields there, then keeps those that chose
// this engine. The RPC keeps about 7 days of events, so known Shields are remembered in a small file.
const MEMORY = new URL("./.guardian-loans.json", import.meta.url);
const loans = new Map(); // shield -> { debt }
const rejected = new Set();
let cursor;

async function consider(id) {
  if (loans.has(id) || rejected.has(id) || !id.startsWith("C")) return;
  try {
    const cfg = await read(id, "config");
    if (cfg?.engine === NL.ENGINE && cfg.debt) {
      loans.set(id, { debt: cfg.debt });
      log(`watching ${short(id)}`);
    } else rejected.add(id);
  } catch (e) {
    if (/HostError/.test(String(e?.message))) rejected.add(id); // not a Shield
    else throw e; // network problem: ask again at the next check
  }
}

async function discover() {
  const before = loans.size;
  if (!cursor) {
    let known = [];
    try { known = JSON.parse(readFileSync(MEMORY, "utf8")); } catch { /* first start */ }
    for (const id of [NL.SHIELD_A, NL.SHIELD_B, NL.SHIELD_C, ...known]) await consider(id);
  }
  const last = (await net(() => server.getLatestLedger())).sequence;
  const sym = (s) => nativeToScVal(s, { type: "symbol" }).toXDR("base64");
  for (let page = 0; page < 30; page++) {
    const from = cursor;
    const r = await net(() => server.getEvents({
      ...(from ? { cursor: from } : { startLedger: Math.max(1, last - 115_000) }),
      filters: [
        { type: "contract", contractIds: [NL.POOL_A, NL.POOL_B], topics: [[sym("borrow"), "**"]] },
        { type: "contract", contractIds: [NL.XBTC], topics: [[sym("CDP"), "**"]] },
      ],
      limit: 200,
    }));
    for (const e of r.events) await consider(String(scValToNative(e.topic[e.topic.length - 1])));
    const done = r.cursor === cursor || Number(BigInt(r.cursor.split("-")[0]) >> 32n) >= last - 1;
    cursor = r.cursor;
    if (done) break;
  }
  if (loans.size !== before && !dry) writeFileSync(MEMORY, JSON.stringify([...loans.keys()], null, 1));
}

// ---------------------------------------------------------------- one check of every loan

async function readRules() {
  const [settings, limits, vaultCash, open] = await Promise.all([
    read(NL.ENGINE, "settings"), read(NL.VAULT, "limits"), read(NL.USDC, "balance", addr(NL.VAULT)), read(NL.PLEDGE_DESK, "open"),
  ]);
  const pledges = await Promise.all(open.map(async (escrow) => {
    const [p, capacity, amount] = await Promise.all([
      read(NL.PLEDGE_DESK, "pledge", addr(escrow)), read(NL.PLEDGE_DESK, "capacity", addr(escrow)), read(NL.USDC, "balance", addr(escrow)),
    ]);
    return { escrow, minFee: p.min_fee, capacity, amount };
  }));
  return { trigger: settings.trigger_hf, vaultMin: limits.min_fee, vaultShare: limits.max_share, vaultCash, pledges };
}

const said = new Map(); // one line per change, not per check
function say(id, text) {
  if (said.get(id) !== text) log(`${short(id)} ${text}`);
  said.set(id, text);
}

/** @returns true while an auction still needs the guardian. */
async function check() {
  let pending = false;
  let rules;
  const state = (await Promise.all([...loans].map(([id, { debt }]) => look(id, debt).catch((e) => {
    log(`${short(id)} not read: ${reason(e)}`);
    pending = true;
    return undefined;
  })))).filter(Boolean);
  async function look(id, debt) {
    const [h, since] = await Promise.all([
      read(NL.ENGINE, "health", addr(id)).catch(refused),
      read(NL.ENGINE, "auction", addr(id)),
    ]);
    const auction = since !== undefined && since !== null;
    const quote = auction ? await read(NL.ENGINE, "quote", addr(id)).catch(refused) : undefined;
    return { id, hf: h?.hf, auction, quote, debtIsUsdc: debt === NL.USDC };
  }
  state.sort((a, b) => Number((a.hf ?? 10n ** 12n) - (b.hf ?? 10n ** 12n))); // the most urgent first
  for (const loan of state) {
    const { id } = loan;
    // The money left is read again before each rescue: the previous one may have used it.
    if (loan.auction || !rules) rules = await readRules();
    const d = decide(loan, rules);
    const hf = loan.hf === undefined ? "?" : (Number(loan.hf) / 1e7).toFixed(3);
    if (d.do === "nothing") { said.delete(id); continue; }
    if (d.do === "wait") {
      say(id, `health ${hf}: ${d.why}`);
      if (!d.outside) pending = true;
      continue;
    }
    if (dry) { say(id, `health ${hf}: would ${d.do} (${d.why})`); continue; }
    try {
      if (d.do === "open") {
        await send(NL.ENGINE, "open", addr(id));
        say(id, `health ${hf}: auction opened`);
        pending = true;
      } else if (d.do === "cancel") {
        await send(NL.ENGINE, "cancel", addr(id));
        say(id, `health ${hf}: auction closed, ${d.why}`);
      } else {
        const r = d.do === "pledge"
          ? await send(NL.PLEDGE_DESK, "rescue", addr(d.escrow), addr(id))
          : await send(NL.VAULT, "rescue", addr(id));
        const after = await read(NL.ENGINE, "health", addr(id));
        say(id, `RESCUED by ${d.do === "pledge" ? `pledge ${short(d.escrow)}` : "the Vault"} at ${pct(r.value.fee)}: ` +
          `${(Number(r.value.debt_repaid) / 1e7).toFixed(2)} USDC repaid, health ${hf} → ${(Number(after.hf) / 1e7).toFixed(3)} ` +
          `https://stellar.expert/explorer/testnet/tx/${r.hash}`);
      }
    } catch (e) {
      // Often: someone else was faster. The next check reads the new state.
      log(`${short(id)} ${d.do} not done: ${reason(e)}`);
      pending = true;
    }
  }
  return pending;
}

// ---------------------------------------------------------------- rounds

const start = Date.now();
let failures = 0;
log(`guardian on testnet, engine ${short(NL.ENGINE)}${dry ? " (dry run: sends nothing)" : ""}`);
while (true) {
  let pending = false;
  try {
    if (!dry) await feeAccount(); // ready before it is needed
    // Known loans first: looking for new ones can wait, a rescue cannot.
    if (!loans.size) await discover();
    pending = await check();
    if (!pending) await discover();
    failures = 0;
  } catch (e) {
    log(`check failed: ${reason(e)}`);
    pending = ++failures < 5;
    if (!watch && !pending) process.exitCode = 1;
  }
  if (!watch && (dry || !pending || Date.now() - start > ROUND_MAX)) break;
  // End of the shift: not in the middle of a rescue, unless it drags on.
  const over = shift === undefined ? -1 : Date.now() - start - shift;
  if (over >= 0 && (!pending || over > ROUND_MAX)) {
    if (failures) process.exitCode = 1; // it ended blind: say so
    break;
  }
  await sleep(pending ? FAST : EVERY);
}
if (!watch) log(`round finished: ${loans.size} loans checked`);
else log(`shift finished: ${loans.size} loans watched`);
