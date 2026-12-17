import { Buffer } from "buffer";
(globalThis as any).Buffer ??= Buffer;

import { PasskeyClient, PasskeyKit } from "passkey-kit";
import { IndexedDBStorage } from "passkey-kit/storage";
import { isKnown, lastCreated, savedByMicrosoft, webAuthn } from "./passkey";
import {
  NL, PASSPHRASE, RPC_URL, ONE, fmt, read, build, submitAssembled, submitXdr,
  deployShield, fundWallet, dripCetes, ensureFeePayer, server,
} from "./chain";
import { setStoryRates, setupDiscover } from "./discover";
import { proofs } from "./proofs";
import { pledgeFee, type Pledge } from "./pledges";
import { account, call, isVarial, leaveVarial, readyForTokens, renderRescuer, setupRescuer, switchWallet, useVarial, walletChoice, walletName, wireChoice } from "./rescuer";
import { DROP, diary, dropLeft, minutes, neighbour, sleepTest } from "./trial";
import { blendPage, realPools, refreshRealPools } from "./mainnet";
import { blendRates, rescueHistory, firstDeposit, feeEarned, realizedApr, toApy, type Rates, type Rescue } from "./yields";

// ---------------------------------------------------------------- setup

const WALLET_WASM = "97ce047884106b1c6c3bb40b8973cc48db1c4dad95c9e20462bf2c701daa764e"; // Passkey Kit, testnet
const passkeys = new IndexedDBStorage();
const kit = new PasskeyKit({
  rpcUrl: RPC_URL,
  networkPassphrase: PASSPHRASE,
  walletWasmHash: WALLET_WASM,
  storage: passkeys,
  WebAuthn: webAuthn,
});

const $ = (id: string) => document.getElementById(id)!;
const KEY_ID = "neverliq:passkey"; // (an earlier name, "neverliq:key-id", could point at a passkey kept elsewhere)
/** Where this browser remembers a wallet's Shield on a pool (pool A keeps its first key). */
// The pool address is part of the key: a Shield belongs to one pool deployment.
const shieldKey = (w: string, p: "A" | "B" | "C" = "A") => `neverliq:shield:${w}:${p}:${{ A: NL.POOL_A, B: NL.POOL_B, C: NL.XBTC }[p].slice(-6)}`;
const explorer = (id: string) =>
  `https://stellar.expert/explorer/testnet/${id.startsWith("G") ? "account" : "contract"}/${id}`;
const short = (id: string) => `${id.slice(0, 5)}…${id.slice(-4)}`;
const link = (id: string, label = short(id)) =>
  `<a class="mono" href="${explorer(id)}" target="_blank" rel="noopener">${label}</a>`;
const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);

let wallet: string | undefined; // the passkey wallet; `account()` is the wallet in use, passkey or Varial
let busy = false;

function toast(msg: string, err = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = err ? "toast err" : "toast";
  t.hidden = false;
  clearTimeout((t as any)._h);
  (t as any)._h = setTimeout(() => (t.hidden = true), err ? 9000 : 5000);
}

/** Run an action with a busy state and user feedback. */
async function act(label: string, fn: () => Promise<unknown>) {
  if (busy) return;
  busy = true;
  document.querySelectorAll("button").forEach((b) => (b.disabled = true));
  toast(`${label}…`);
  try {
    await fn();
    await refresh();
    toast(`${label}: done ✓`);
  } catch (e: any) {
    console.error(e);
    toast(`${label}: ${e?.message ?? e}`, true);
  } finally {
    busy = false;
    await refresh();
    document.querySelectorAll("button").forEach((b) => (b.disabled = false));
  }
}

// ---------------------------------------------------------------- pages and theme

const PAGES = ["discover", "overview", "loan", "rescuer", "market", "vault", "pledges", "demo"] as const;

function route() {
  let page = location.hash.slice(1).split("/")[0] || "discover";
  if (!PAGES.includes(page as any) || (page === "demo" && !isLocal)) page = "discover";
  document.querySelectorAll<HTMLElement>("[data-page]").forEach((s) => (s.hidden = s.dataset.page !== page));
  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((a) => {
    a.classList.toggle("on", a.dataset.nav === page);
    if (a.dataset.nav === page) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  document.querySelector("aside")!.classList.remove("open");
  $("menu-btn").setAttribute("aria-expanded", "false");
  window.scrollTo({ top: 0 });
  if (page === "loan" && last) renderLoan(last).catch(console.error);
}

const SUN = `<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`;
const MOON = `<svg class="i" viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></svg>`;

function setupShell() {
  const theme = $("theme");
  const paint = () => {
    const night = document.documentElement.dataset.theme !== "light";
    theme.innerHTML = night ? SUN : MOON;
    theme.title = night ? "Day mode" : "Night mode";
    theme.setAttribute("aria-label", night ? "Switch to day mode" : "Switch to night mode");
  };
  theme.onclick = () => {
    const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem("neverliq:theme", t); } catch { /* storage unavailable */ }
    paint();
  };
  paint();
  $("menu-btn").onclick = () => {
    const open = document.querySelector("aside")!.classList.toggle("open");
    $("menu-btn").setAttribute("aria-expanded", String(open));
  };
  if (isLocal) document.querySelectorAll<HTMLElement>(".demo-only").forEach((e) => (e.hidden = false));
  setupDiscover();
  window.addEventListener("hashchange", route);
  route();
}

// ---------------------------------------------------------------- reading the chain

type Health = { collateral: bigint; liability: bigint; hf: bigint; liq_premium: bigint };
type Quote = { fee: bigint; fee_cap: bigint; debt_repaid: bigint; collateral_out: bigint };
export type Loan = {
  id: string; label: string; pool: "A" | "B" | "C"; mine?: boolean;
  h?: Health; auction: boolean; q?: Quote;
  /** This Shield still points at an earlier engine: the current one cannot rescue it. */
  oldEngine?: boolean;
};

/** Real logos (web/public/logos, sources in its README). */
const LOGO: Record<string, string> = { XLM: "xlm.svg", USDC: "usdc.svg", CETES: "cetes.png", BTC: "btc.svg", xBTC: "btc.svg", NVDA: "nvda.svg" };
const coin = (sym: string) => `<img class="coin" src="/logos/${LOGO[sym]}" alt="${sym}" title="${sym}" width="32" height="32" />`;
const pair = (a: string, b: string) => `<span class="pair">${coin(a)}${coin(b)}</span>`;

/** What backs the loan: crypto, a tokenized government bond, or a stock. */
type Kind = "crypto" | "bond" | "stock";
const KIND: Record<Kind, string> = { crypto: "Crypto", bond: "Tokenized bond", stock: "Stock" };
const kindTag = (k: Kind) => `<span class="kind k-${k}">${KIND[k]}</span>`;

const POOLS = {
  A: { name: "Blend pool A", kind: "crypto" as Kind, coll: "XLM", debt: "USDC", what: "Stellar lumens" },
  B: { name: "Blend pool B", kind: "bond" as Kind, coll: "CETES", debt: "USDC", what: "Mexican Treasury bills (Etherfuse CETES)" },
  C: { name: "EquitX xBTC", kind: "crypto" as Kind, coll: "XLM", debt: "xBTC", what: "synthetic Bitcoin debt" },
};

async function balance(token: string, who: string): Promise<bigint> {
  try {
    return BigInt(await read(token, "balance", { id: who }));
  } catch {
    return 0n;
  }
}

async function health(shield: string): Promise<Health | undefined> {
  try {
    return await read<Health>(NL.ENGINE, "health", { shield });
  } catch {
    return undefined;
  }
}

async function openPledges(): Promise<Pledge[]> {
  if (!NL.PLEDGE_DESK) return [];
  const escrows: string[] = await read(NL.PLEDGE_DESK, "open").catch(() => []);
  return Promise.all(
    escrows.map(async (escrow) => {
      const [p, capacity] = await Promise.all([
        read(NL.PLEDGE_DESK, "pledge", { escrow }),
        read(NL.PLEDGE_DESK, "capacity", { escrow }),
      ]);
      return { escrow, backer: p.backer, minFee: BigInt(p.min_fee), capacity: BigInt(capacity) };
    }),
  );
}

async function loadLoan(l: Omit<Loan, "auction">): Promise<Loan> {
  const [h, auction, cfg] = await Promise.all([
    health(l.id),
    read(NL.ENGINE, "auction", { shield: l.id }).catch(() => undefined),
    read(l.id, "config").catch(() => undefined),
  ]);
  const open = auction !== undefined && auction !== null;
  const q = open ? await read<Quote>(NL.ENGINE, "quote", { shield: l.id }).catch(() => undefined) : undefined;
  return { ...l, h, auction: open, q, oldEngine: cfg !== undefined && cfg.engine !== NL.ENGINE };
}

/** NVDA price pushed on-chain by the price robot (feed for the upcoming stock pools). */
async function nvdaPrice(): Promise<{ price: bigint; age: number } | undefined> {
  if (!NL.NVDA_FEED) return undefined;
  const p = await read(NL.NVDA_FEED, "lastprice", { asset: { tag: "Other", values: ["NVDA"] } }).catch(() => undefined);
  return p ? { price: BigInt(p.price), age: Math.max(0, Math.round(Date.now() / 1000 - Number(p.timestamp))) } : undefined;
}
const ago = (s: number) => (s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`);

/** Rates and earnings, all read on-chain (see yields.ts); a part that fails stays undefined. */
async function loadYields() {
  const pool = async (id: string): Promise<Rates | undefined> => {
    const [r, c] = await Promise.all([read(id, "get_reserve", { asset: NL.USDC }), read(id, "get_config")]);
    return blendRates(r.config, r.data, Number(c.bstop_rate));
  };
  const poolInfo = async (id: string, coll: string) => {
    const [x, u] = await Promise.all([read(id, "get_reserve", { asset: coll }), read(id, "get_reserve", { asset: NL.USDC })]);
    const S12 = 1e12;
    const supplied = (Number(u.data.b_supply) * Number(u.data.b_rate)) / S12;
    const borrowed = (Number(u.data.d_supply) * Number(u.data.d_rate)) / S12;
    return { collCFactor: Number(x.config.c_factor) / ONE, usdcLFactor: Number(u.config.l_factor) / ONE, // Blend refuses a loan that would push the pool over its maximum usage.
      usdcFree: BigInt(Math.max(0, Math.floor((supplied * Number(u.config.max_util)) / ONE - borrowed))) };
  };
  const [a, b, xbtcRate, rescues, since, aInfo, bInfo, xbtcRatio] = await Promise.all([
    pool(NL.POOL_A).catch(() => undefined),
    pool(NL.POOL_B).catch(() => undefined),
    read<number>(NL.XBTC, "get_interest_rate").then(Number).catch(() => undefined),
    rescueHistory(server, NL.ENGINE, NL.PLEDGE_DESK).catch(() => undefined),
    firstDeposit(server, NL.VAULT).catch(() => undefined),
    poolInfo(NL.POOL_A, NL.XLM).catch(() => undefined),
    poolInfo(NL.POOL_B, NL.CETES).catch(() => undefined),
    read<number>(NL.XBTC, "minimum_collateralization_ratio").then(Number).catch(() => undefined),
  ]);
  return { rates: { A: a, B: b } as Record<string, Rates | undefined>, xbtcRate, rescues, since, poolA: aInfo, pools: { A: aInfo, B: bInfo }, xbtcRatio };
}

/** What a group of rescuers earned (USDC loans only: pool C is repaid in xBTC). */
function earned(rescues: Rescue[] | undefined, who: string) {
  const mine = (rescues ?? []).filter((r) => r.rescuer === who);
  return { count: mine.length, usdc: mine.reduce((a, r) => a + feeEarned(r), 0n), avgFee: mine.length ? mine.reduce((a, r) => a + r.fee, 0n) / BigInt(mine.length) : 0n };
}

const apr = (x: number | undefined, d = 2) => (x === undefined ? "—" : `${(x * 100).toFixed(d)} %`);

/** Everything the pages show, read once per refresh. */
async function loadState() {
  const list: Omit<Loan, "auction">[] = [];
  // Every Shield created in this browser, even before the wallet reconnects.
  for (const k of Object.keys(localStorage).filter((k) => k.startsWith("neverliq:shield:"))) {
    const [, , owner, p = "A"] = k.split(":");
    const pool = (p === "B" || p === "C" ? p : "A") as "A" | "B" | "C";
    const mine = owner === account();
    list.push({ id: localStorage.getItem(k)!, pool, mine, label: mine ? "Your loan" : "Loan from this browser" });
  }
  const near = neighbour();
  if (near) list.push({ id: near, pool: "A", label: "Neighbour's loan" });
  list.push(
    { id: NL.SHIELD_A, pool: "A", label: "Demo loan" },
    { id: NL.SHIELD_B, pool: "B", label: "Demo loan" },
    { id: NL.SHIELD_C, pool: "C", label: "Demo loan" },
  );
  const [loans, settings, limits, pledges, vault, nvda, yields, protocolFee, treasury, drop] = await Promise.all([
    Promise.all(list.map(loadLoan)),
    read(NL.ENGINE, "settings").catch(() => undefined),
    read(NL.VAULT, "limits").catch(() => undefined),
    openPledges().catch(() => [] as Pledge[]),
    Promise.all([
      read(NL.VAULT, "total_value").catch(() => 0n),
      read(NL.VAULT, "total_shares").catch(() => 0n),
      balance(NL.USDC, NL.VAULT),
      balance(NL.XLM, NL.VAULT),
      balance(NL.CETES, NL.VAULT),
    ]),
    nvdaPrice(),
    loadYields(),
    read(NL.ENGINE, "protocol_fee").then(BigInt).catch(() => 25_000n),
    Promise.all([balance(NL.XLM, NL.TREASURY), balance(NL.CETES, NL.TREASURY)]),
    dropLeft().catch(() => 0),
  ]);
  return {
    protocolFee, // NeverLiq's own fee, on top of the rescuer's (7 decimals)
    drop, // seconds left of the price drop a visitor started, 0 if none
    treasury: { xlm: treasury[0], cetes: treasury[1] },
    loans,
    pledges,
    nvda,
    yields,
    trigger: settings ? Number(settings.trigger_hf) / ONE : 1.1,
    step: settings ? BigInt(settings.fee_step) : 10_000n, // fee rise per ledger (~5 s)
    maxFee: settings ? BigInt(settings.max_fee) : 500_000n,
    vaultMin: limits ? BigInt(limits.min_fee) : 200_000n, // 7 decimals
    vault: { value: BigInt(vault[0]), shares: BigInt(vault[1]), usdc: vault[2], xlm: vault[3], cetes: vault[4] },
  };
}
export type State = Awaited<ReturnType<typeof loadState>>;

// ---------------------------------------------------------------- shared views

const pct = (v: bigint, d = 2) => `${fmt(v * 100n, d)} %`;

/** Green from here: a rescue brings a loan back to 1.25, and prices move a little right after. */
const SAFE = 1.2;

/** Health gauge from 0.95 to 1.55: liquidation 1.00, rescue 1.10, target 1.25. */
function gauge(hf: bigint | undefined, big = false) {
  const inf = hf === undefined || hf > 1000n * BigInt(ONE);
  const v = inf ? Infinity : Number(hf) / ONE;
  const pos = (x: number) => Math.max(0, Math.min(100, ((x - 0.95) / 0.6) * 100));
  const cls = v >= SAFE ? "s-safe" : v >= 1.1 ? "s-watch" : "s-danger";
  const labels = big && !inf
    ? `<div class="glbl"><span style="left:${pos(1)}%">1.00 liquidation</span><span style="left:${pos(1.1)}%">1.10 rescue</span><span style="left:${pos(1.25)}%">1.25 target</span></div>`
    : "";
  return `<div class="gauge ${big ? "big-gauge" : ""}${inf ? " nodebt" : ""}"><span class="hfv ${cls}">${inf ? "No loan yet" : v.toFixed(3)}</span>
    <div class="gbar">${inf ? "" : `<i style="left:${pos(v)}%"></i>`}</div>${labels}</div>`;
}

function status(l: Loan, trigger: number) {
  if (!l.h) return `<span class="pill s-watch">no price</span>`;
  const v = Number(l.h.hf) / ONE;
  if (BigInt(l.h.liability) === 0n) return "";
  if (l.auction) return `<span class="pill s-danger">auction open</span>`;
  if (v < trigger) return `<span class="pill s-danger">at risk</span>`;
  if (v < SAFE) return `<span class="pill s-watch">watch</span>`;
  return `<span class="pill s-safe">safe</span>`;
}

const ENGINE_ERRORS: Record<number, string> = {
  1: "this loan is not at risk (health is above 1.10)",
  2: "an auction is already open for this loan",
  6: "no fresh Reflector price right now, try again in a minute",
};
const VAULT_ERRORS: Record<number, string> = {
  4: "the auction fee is still under the vault's minimum, wait a few seconds",
  5: "the loan is too close to liquidation for the vault's risk limit",
  6: "this rescue would use more than half of the vault",
  7: "no fresh Reflector price right now, try again in a minute",
};
const PLEDGE_ERRORS: Record<number, string> = {
  3: "this pledge was already used or taken back",
  5: "the auction fee is still under the backer's minimum, wait a few seconds",
  6: "this rescue needs more USDC than the pledge holds",
};

/** Turn "Error(Contract, #4)" into a sentence a user understands. */
async function explain<T>(codes: Record<number, string>, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    const n = Number(String(e?.message ?? e).match(/Error\(Contract, #(\d+)\)/)?.[1]);
    throw codes[n] ? new Error(codes[n]) : e;
  }
}

// ---------------------------------------------------------------- top bar

const ASSETS = [
  { name: "XLM", id: NL.XLM },
  { name: "USDC", id: NL.USDC },
  { name: "CETES", id: NL.CETES, note: "MXN" },
];

async function renderPrices() {
  const parts = await Promise.all(
    ASSETS.map(async (a) => {
      try {
        const [p, shock, left] = await Promise.all([
          read(NL.ORACLE_ID, "lastprice", { asset: { tag: "Stellar", values: [a.id] } }),
          read<number>(NL.ORACLE_ID, "shock", { asset: a.id }).catch(() => 0),
          a.name === "XLM" ? dropLeft().catch(() => 0) : 0,
        ]);
        const age = Math.round(Date.now() / 1000 - Number(p.timestamp));
        const s = left ? ` −24% · ${minutes(left)}` : Number(shock) > 0 ? ` −${Number(shock) / 100}%` : "";
        return `<span class="price${s ? " shock" : ""}" title="Reflector ${a.note ?? a.name}, ${age}s old${left ? `, with the price drop a visitor started: the live price is back in ${minutes(left)}` : s ? ", demo shock on top" : ""}">${a.name} <b>$${fmt(p.price, 4)}</b>${s}</span>`;
      } catch {
        return `<span class="price">${a.name} n/a</span>`;
      }
    }),
  );
  // Pool C (EquitX) reads BTC and XLM by symbol through its own adapter.
  const [btc, xlmC, nvda] = await Promise.all([
    read(NL.ORACLE_C, "lastprice", { asset: { tag: "Other", values: ["BTC"] } })
      .then((p: any) => `<span class="price" title="Reflector BTC, used by EquitX xBTC (pool C)">BTC <b>$${fmt(p.price, 0)}</b></span>`)
      .catch(() => `<span class="price">BTC n/a</span>`),
    read<number>(NL.ORACLE_C, "shock", { asset: NL.XLM }).catch(() => 0),
    nvdaPrice(),
  ]);
  const stock = nvda
    ? `<span class="price robot-price" title="NVIDIA, brought on-chain by the NeverLiq price robot (${ago(nvda.age)}), for the upcoming stock pool">NVDA <b>$${fmt(nvda.price, 2)}</b></span>`
    : "";
  const shockC = Number(xlmC) > 0 ? `<span class="price shock" title="Demo shock on pool C's price adapter">pool C XLM −${Number(xlmC) / 100}%</span>` : "";
  $("prices").innerHTML = `<span class="live" title="Prices from the Reflector oracle, refreshed every 10 s">Reflector</span>${parts.join("")}${btc}${shockC}${stock}`;
}

/** The kit remembers every wallet created in this browser: offer the last one if our own note of it is gone. */
async function recallWallet() {
  if (localStorage.getItem(KEY_ID)) return;
  const all = (await passkeys.getAll().catch(() => [])).filter((p) => p.contractId);
  const last = all.sort((a, b) => (b.lastUsedAt ?? b.createdAt ?? 0) - (a.lastUsedAt ?? a.createdAt ?? 0))[0];
  if (last) localStorage.setItem(KEY_ID, last.keyId);
}

function renderWalletBar() {
  const el = $("walletbar");
  const me = account();
  if (!me) {
    // "Reconnect" only when this browser knows a wallet: a button that cannot work only gets people stuck.
    const saved = localStorage.getItem(KEY_ID);
    const title = "A Stellar smart wallet unlocked by Face ID, fingerprint or PIN";
    el.innerHTML = `<button class="wallet plain" id="varial-in" title="Varial (ex-Freighter), the Stellar browser extension">Connect Varial</button>` + (saved
      ? `<button class="wallet" id="create" title="${title}">New wallet</button>
         <button class="wallet cta" id="connect" title="Use the passkey wallet you created here">Reconnect</button>`
      : `<button class="wallet cta" id="create" title="${title}">Create passkey wallet</button>`);
    $("varial-in").onclick = () => act("Connecting Varial", async () => {
      const then = nextPage();
      await useVarial();
      location.hash = then;
    });
    $("create").onclick = () => act("Creating your passkey wallet", () => createWallet());
    if (saved) $("connect").onclick = () => act("Connecting", connect);
    return;
  }
  el.innerHTML = `
    <a class="wallet" href="${explorer(me)}" target="_blank" rel="noopener" title="${walletName()}, on stellar.expert"><span class="dot${isVarial() ? " v" : ""}"></span>${short(me)}</a>
    <button class="round" id="logout" title="Disconnect" aria-label="Disconnect"><svg class="i" viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg></button>`;
  $("logout").onclick = () => {
    leaveVarial();
    leavePasskey();
    refresh();
  };
}

function leavePasskey() {
  if (wallet) kit.disconnect();
  wallet = undefined;
}

/** Once the wallet is there: stay on the page that needs it, else go to "My loan". */
const nextPage = () => (/^#(rescuer|loan)/.test(location.hash) ? location.hash.slice(1) : "loan");

// ---------------------------------------------------------------- overview

function renderOverview(s: State) {
  const atRisk = s.loans.filter((l) => l.h && Number(l.h.hf) / ONE < s.trigger).length;
  const ready = s.pledges.reduce((a, p) => a + p.capacity, 0n) + s.vault.usdc;
  $("kpis").innerHTML = `
    <div class="kpi"><small>Loans protected</small><b>${s.loans.length}</b></div>
    <div class="kpi"><small>At risk now</small><b class="${atRisk ? "warn" : ""}">${atRisk}</b></div>
    <div class="kpi"><small>USDC ready to rescue</small><b>$${fmt(ready, 0)}</b></div>
    <div class="kpi"><small>Max rescue fee</small><b>${pct(s.maxFee, 0)}</b></div>`;
  const risk = $("risk-count");
  risk.hidden = atRisk === 0;
  risk.textContent = String(atRisk);

  // One column per borrower question; the demo loans' health lives on the Rescue market page.
  // Target, not a promise: the fee at which the Vault steps in + NeverLiq's fee (both read on-chain). The hard cap is s.maxFee.
  const neverliq = `<b class="s-safe big">~${pct(s.vaultMin + s.protocolFee)}</b>`;
  const maxBlend = (k: "A" | "B") => {
    const p = s.yields.pools?.[k];
    return p ? `<b>${Math.round(p.collCFactor * p.usdcLFactor * 100)} %</b>` : "—";
  };
  // The same figure on the real Blend pool, in small under ours (nothing if mainnet does not answer).
  const real = (v?: string) => (v === undefined ? "" : `<small class="real">mainnet ${v}</small>`);
  const compact = (n: number) => `$${new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 }).format(n).toLowerCase()}`;
  const free = (k: "A" | "B") => {
    const p = s.yields.pools?.[k];
    const m = realPools[k];
    return (p ? `<b>$${fmt(p.usdcFree, 0)}</b>` : "—") + real(m && (m.open ? compact(m.free) : "frozen"));
  };
  const rate = (k: "A" | "B") => {
    const r = s.yields.rates[k];
    const m = realPools[k]?.apy;
    return (r ? `<b>${apr(toApy(r.borrowApr))}</b>` : "—") + real(m === undefined ? undefined : apr(m));
  };
  const row = (o: { pool: string; id: string; page?: string; coll: string; debt: string; kind: Kind; rate: string; max: string; free: string; liq: string; cta: string }) => `<tr>
      <td><div class="asset">${pair(o.coll, o.debt)}<div><b>${o.pool}</b><small><a href="${explorer(o.id)}" target="_blank" rel="noopener">testnet ↗</a>${o.page ? ` · <a href="${o.page}" target="_blank" rel="noopener">mainnet ↗</a>` : ""}</small></div></div></td>
      <td><b>${o.coll} → ${o.debt}</b> ${kindTag(o.kind)}</td>
      <td class="liq"><b class="s-danger big">${o.liq === "—" ? "—" : "−" + o.liq}</b></td>
      <td class="nl">${neverliq}</td>
      <td>${o.rate}</td><td>${o.max}</td><td>${o.free}</td>
      <td class="go">${o.cta}</td>
    </tr>`;
  const rows = [
    row({ pool: "Blend", page: blendPage("A"), id: NL.POOL_A, coll: "XLM", debt: "USDC", kind: "crypto", rate: rate("A"), max: maxBlend("A"), free: free("A"), liq: penalty("A", s), cta: `<a class="btn primary sm" href="#loan/A">Borrow</a>` }),
    row({ pool: "Blend", page: blendPage("B"), id: NL.POOL_B, coll: "CETES", debt: "USDC", kind: "bond", rate: rate("B"), max: maxBlend("B"), free: free("B"), liq: penalty("B", s), cta: `<a class="btn primary sm" href="#loan/B">Borrow</a>` }),
    row({ pool: "EquitX", id: NL.XBTC, coll: "XLM", debt: "xBTC", kind: "crypto",
      rate: s.yields.xbtcRate === undefined ? "—" : `<b>${apr(toApy(s.yields.xbtcRate / 10_000))}</b>`,
      max: s.yields.xbtcRatio ? `<b>${Math.floor(1_000_000 / s.yields.xbtcRatio)} %</b>` : "—",
      free: `<b style="white-space:nowrap">On demand</b>`, liq: penalty("C", s), cta: `<a class="btn primary sm" href="#loan/C">Borrow</a>` }),
  ];
  rows.push(`<tr class="soon">
      <td><div class="asset">${pair("NVDA", "USDC")}<div><b>NVIDIA</b> <span class="pill s-soon">coming soon</span><small>${nvdaCell(s)}</small></div></div></td>
      <td><b>NVDA → USDC</b> ${kindTag("stock")}</td>
      <td class="liq">—</td>
      <td class="nl">—</td>
      <td colspan="3" class="muted">Same Blend v2 pool design, priced by the NeverLiq price robot</td>
      <td class="go"><button class="btn sm" disabled>Soon</button></td>
    </tr>`);
  $("markets").innerHTML = `<table>
    <tr><th>Pool</th><th>I deposit → I borrow</th><th class="liq">Liquidation penalty<br><span>Blend / EquitX</span></th><th class="nl">Rescue fee<br><span>All included · target</span></th><th>APY Borrow</th><th>Max I can borrow</th><th>Available</th><th class="go"></th></tr>
    ${rows.join("")}</table>`;

  // Side panel: lowest and highest penalty of the open pools.
  const costs = (["A", "B", "C"] as const).map((p) => parseInt(penalty(p, s))).filter((n) => !Number.isNaN(n));
  if (costs.length) $("liqrange").textContent = `${Math.min(...costs)} to ${Math.max(...costs)} %`;

  // The three kinds of collateral at a glance.
  $("kinds").innerHTML = `
    <div class="kcard"><div class="logos">${coin("XLM")}${coin("BTC")}</div>${kindTag("crypto")}
      <b>XLM, Bitcoin</b><span>Blend pool A and EquitX xBTC</span><span class="pill s-safe">live on testnet</span></div>
    <div class="kcard"><div class="logos">${coin("CETES")}</div>${kindTag("bond")}
      <b>Mexican Treasury bills (CETES)</b><span>Etherfuse bonds on Stellar, priced with Reflector's MXN rate</span><span class="pill s-safe">live on testnet</span></div>
    <div class="kcard soon"><div class="logos">${coin("NVDA")}</div>${kindTag("stock")}
      <b>NVIDIA (NVDA)</b><span>Price brought on-chain by the NeverLiq price robot${s.nvda ? `: <b class="num">$${fmt(s.nvda.price, 2)}</b>` : ""}</span><span class="pill s-soon">coming soon</span></div>`;
}

/** "Discover": live rates in the story, and the latest real rescues. */
function renderDiscover(s: State) {
  const x = s.yields.pools?.A;
  setStoryRates({
    penalty: x ? (1 - x.collCFactor * x.usdcLFactor) / 2 : undefined,
    rescuer: Number(s.vaultMin) / ONE,
    protocol: Number(s.protocolFee) / ONE,
    cap: Number(s.maxFee) / ONE,
  });
  const known = new Map(s.loans.map((l) => [l.id, l.pool]));
  const who = (r: string) => (r === NL.VAULT ? "Rescue Vault" : r === NL.PLEDGE_DESK ? "Pledge" : "Outside rescuer");
  const list = proofs(s.yields.rescues, (id) => known.get(id), who).slice(0, 4);
  $("proofs").innerHTML = `<table><tr><th>Loan</th><th>Rescued by</th><th>Debt repaid</th><th>Cost, all included</th><th></th></tr>${list
    .map((p) => {
      const l = POOLS[p.pool];
      return `<tr><td><div class="asset">${pair(l.coll, l.debt)}${l.coll} → ${l.debt}</div></td><td>${p.by}</td><td>${fmt(p.debtRepaid, p.pool === "C" ? 5 : 2)} ${l.debt}</td>
        <td><b>${pct(p.fee + s.protocolFee)}</b></td><td class="act"><a href="https://stellar.expert/explorer/testnet/tx/${p.tx}" target="_blank" rel="noopener">transaction ↗</a></td></tr>`;
    })
    .join("")}</table>`;
}

/** The robot's NVDA price and its age, in place of a health gauge. */
function nvdaCell(s: State) {
  if (!s.nvda) return `<span class="muted">price robot not started</span>`;
  return `<span class="hfv num">$${fmt(s.nvda.price, 2)}</span><small><span class="robot">price robot</span> · ${ago(s.nvda.age)}</small>`;
}

// ---------------------------------------------------------------- my loan

type LoanPool = "A" | "B" | "C";
/** The three pools a user can borrow on from the app. */
const LOAN: Record<LoanPool, { title: string; coll: string; collId: string; debt: string; debtId: string; equitx: boolean; pool: string; fund: string; fundAmount: number }> = {
  A: { title: "Blend pool A", coll: "XLM", collId: NL.XLM, debt: "USDC", debtId: NL.USDC, equitx: false, pool: NL.POOL_A, fund: "Get 5,000 test XLM", fundAmount: 4000 },
  B: { title: "Blend pool B", coll: "CETES", collId: NL.CETES, debt: "USDC", debtId: NL.USDC, equitx: false, pool: NL.POOL_B, fund: "Get 20,000 test CETES", fundAmount: 20000 },
  C: { title: "EquitX xBTC", coll: "XLM", collId: NL.XLM, debt: "xBTC", debtId: NL.XBTC, equitx: true, pool: NL.XBTC, fund: "Get 5,000 test XLM", fundAmount: 4000 },
};
/** Pool chosen on "My loan", from the address: #loan/B. */
const loanPool = (): LoanPool => {
  const p = location.hash.split("/")[1]?.toUpperCase();
  return p === "B" || p === "C" ? p : "A";
};

/** Collateral factor of a pool (share of the collateral value that counts), read on-chain. */
function collFactor(p: LoanPool, s: State): number {
  if (p === "C") return s.yields.xbtcRatio ? 10_000 / s.yields.xbtcRatio : 1 / 1.1;
  return s.yields.pools?.[p]?.collCFactor ?? 0.75;
}
const debtFactor = (p: LoanPool, s: State) => (p === "C" ? 1 : s.yields.pools?.[p]?.usdcLFactor ?? 0.75);

/** What a liquidation costs the borrower, from the pool's own settings:
 *  Blend v2 gives (1 − c × l) ÷ 2 to the liquidator; EquitX keeps all the XLM above the debt. */
function penalty(p: LoanPool, s: State): string {
  if (p === "C") return s.yields.xbtcRatio ? `${Math.round(s.yields.xbtcRatio / 100 - 100)} %` : "—";
  const x = s.yields.pools?.[p];
  return x ? `${Math.round((1 - x.collCFactor * x.usdcLFactor) * 50)} %` : "—";
}

/** The pool behind "My loan": where it is and what it costs, read from the pool. */
function poolPanel(s: State, p: LoanPool = loanPool()) {
  const c = LOAN[p];
  const max = Math.round(collFactor(p, s) * debtFactor(p, s) * 100);
  const r = p === "C" ? undefined : s.yields.rates[p];
  const info = s.yields.pools?.[p as "A" | "B"];
  const stats =
    p === "C"
      ? `<div class="stat"><small>Interest (xBTC)</small><b>${s.yields.xbtcRate === undefined ? "—" : (s.yields.xbtcRate / 100).toFixed(2) + " %"}</b><small>per year, set by EquitX</small></div>
         <div class="stat"><small>Available</small><b>on demand</b><small>xBTC is minted against your XLM</small></div>`
      : `<div class="stat"><small>APY Borrow (USDC)</small><b>${apr(toApy(r?.borrowApr))}</b><small>variable</small></div>
         <div class="stat"><small>APY Deposit (USDC)</small><b>${apr(toApy(r?.supplyApr))}</b><small>paid to USDC lenders</small></div>
         <div class="stat"><small>Pool usage</small><b>${r ? (r.util * 100).toFixed(1) + " %" : "—"}</b><small>${info ? fmt(info.usdcFree, 0) + " USDC free to borrow" : ""}</small></div>`;
  return `<div class="poolinfo">
      <div class="asset">${pair(c.coll, c.debt)}<div><b>${c.title}</b> <span class="tag">${p === "C" ? "EquitX" : "Blend v2"} · testnet</span><small>Contract ${link(c.pool)} · prices ${link(p === "C" ? NL.ORACLE_C : NL.ORACLE_ID, "Reflector adapter")}</small></div></div>
      <div class="grid">
        ${stats}
        <div class="stat"><small>Max I can borrow</small><b>${max} %</b><small>of the ${c.coll} value</small></div>
      </div>
      <p class="note">Your ${c.coll} stays in your Shield's ${p === "C" ? "EquitX" : "Blend"} position and earns no interest.
        NeverLiq adds no fee on the loan itself: a fee is paid only if your loan is rescued.</p>
    </div>`;
}

/** The 4 steps to a protected loan, each done, current or still ahead. */
function loanSteps(done: number, p: LoanPool, funds = true) {
  const c = LOAN[p];
  const steps = [
    ["Wallet", "Passkey (Face ID, fingerprint or PIN) or Varial (ex-Freighter)."],
    ["Test funds", `${c.fund}, free, to use as collateral.`],
    ["Shield", `Create my Shield: your own position on ${c.title}, watched by NeverLiq.`],
    [p === "C" ? "Open the loan" : "Deposit & borrow", p === "C" ? "Deposit XLM and mint xBTC in one step (health 1.40)." : `Deposit ${c.coll}, then borrow USDC (or Borrow to health 1.40).`],
  ];
  $("loansteps").innerHTML = steps
    .map(([t, d], i) => {
      const ok = i < done && (funds || i !== 1);
      return `<li class="${ok ? "done" : i === (funds ? done : 1) ? "now" : ""}"><span class="n">${ok ? "✓" : i + 1}</span><b>${t}</b><span>${d}</span></li>`;
    })
    .join("");
}

/** Pool tabs and title of "My loan". */
function loanHead(p: LoanPool) {
  const c = LOAN[p];
  $("loansub").textContent = `${c.title} · ${c.coll} collateral → ${c.debt} · protected by NeverLiq from the first ${c.debt} borrowed`;
  $("loanpick").innerHTML = (["A", "B", "C"] as const)
    .map((k) => `<a class="pick${k === p ? " on" : ""}" href="#loan/${k}">${pair(LOAN[k].coll, LOAN[k].debt)}<span>${LOAN[k].coll} → ${LOAN[k].debt}<small>${LOAN[k].title}</small></span></a>`)
    .join("");
}

/** USD prices (7 decimals) of XLM and BTC as EquitX sees them. */
async function equitxPrices() {
  const q = (sym: string) => read(NL.ORACLE_C, "lastprice", { asset: { tag: "Other", values: [sym] } }).then((r: any) => Number(r.price) / ONE);
  const [xlm, btc] = await Promise.all([q("XLM"), q("BTC")]);
  return { xlm, btc };
}

/** Draws of "My loan" can overlap (10 s refresh, pool change): only the latest one may write. */
let loanDraw = 0;

async function renderLoan(s: State) {
  const draw = ++loanDraw;
  const p = loanPool();
  const c = LOAN[p];
  loanHead(p);
  const wEl = $("wallet");
  const el = $("loan");
  const me = account();
  if (!me) {
    loanSteps(0, p);
    walletChoice(wEl);
    el.innerHTML = poolPanel(s, p);
    el.hidden = false;
    return;
  }
  el.hidden = false;
  const [xlm, usdc, cetes, xbtc] = await Promise.all([
    balance(NL.XLM, me),
    balance(NL.USDC, me),
    balance(NL.CETES, me),
    balance(NL.XBTC, me),
  ]);
  if (draw !== loanDraw || account() !== me) return;
  const collBal = p === "B" ? cetes : xlm;
  wEl.innerHTML = `
    <h3>${walletName()} <span class="tag">borrower</span></h3>
    <div class="grid">
      <div class="stat"><small>Address</small><b>${link(me)}</b></div>
      <div class="stat"><small>XLM</small><b>${fmt(xlm)}</b></div>
      ${p === "B" ? `<div class="stat"><small>CETES</small><b>${fmt(cetes)}</b></div>` : ""}
      <div class="stat"><small>${p === "C" ? "xBTC" : "USDC"}</small><b>${p === "C" ? fmt(xbtc, 6) : fmt(usdc)}</b></div>
    </div>
    <div class="row"><button class="btn${collBal > 0n ? "" : " primary"}" id="fund">${c.fund}</button>${switchWallet()}</div>`;
  wireChoice(wEl);
  $("fund").onclick = () =>
    p === "B"
      ? act("Sending 20,000 test CETES", async () => { await readyForTokens(); await dripCetes(me); })
      : act("Sending 5,000 test XLM", () => fundWallet(me, 5000));

  const shield = localStorage.getItem(shieldKey(me, p));
  if (!shield) {
    loanSteps(collBal > 0n ? 2 : 1, p);
    el.innerHTML = `
      <h3>Shield <span class="tag">not created yet</span></h3>
      <p class="muted">A <b>Shield</b> is your own small contract that holds your ${p === "C" ? "EquitX" : "Blend"} position.
        You alone can deposit, borrow, repay and withdraw. The NeverLiq engine can do one thing only:
        let a rescuer repay part of your debt when you are at risk, within a capped fee.</p>
      ${poolPanel(s, p)}
      <div><button class="btn primary" id="mkshield">Create my Shield on ${c.title}</button></div>`;
    $("mkshield").onclick = () =>
      act("Creating your Shield", async () => {
        const id = await deployShield(me, p);
        localStorage.setItem(shieldKey(me, p), id);
      });
    return;
  }
  // Keep what the user is typing across the 10 s refresh.
  const typed = Object.fromEntries(
    ["dep", "bor", "rep"].map((id) => [id, (document.getElementById(id) as HTMLInputElement | null)?.value]),
  );
  const focused = document.activeElement?.id;
  const l = s.loans.find((x) => x.id === shield);
  const h = l?.h;
  const cf = collFactor(p, s);
  const lf = debtFactor(p, s);
  const coll = h ? Number(h.collateral) / cf : 0;
  const debtUsd = h ? Number(h.liability) * lf : 0;
  // EquitX: the debt in xBTC comes from the CDP itself.
  const cdp = p === "C" ? await read(shield, "cdp").catch(() => undefined) : undefined;
  if (draw !== loanDraw) return;
  const opened = p !== "C" || (cdp && Number(cdp.asset_lent) > 0);
  loanSteps(debtUsd > 0 ? 4 : 3, p, coll > 0 || collBal > 0n);
  if (coll > 0) $("fund").classList.remove("primary");
  const debtText = p === "C" ? `${cdp ? fmt(cdp.asset_lent, 6) : "0"} xBTC` : `${fmt(debtUsd)} USDC`;
  const liq = penalty(p, s);
  const actions = opened
    ? `<label class="field"><input id="dep" type="number" value="${c.fundAmount}" min="1" aria-label="${c.coll} to deposit" /><span>${c.coll}</span><button class="btn${coll > 0 || collBal === 0n ? "" : " primary"}" id="bdep">Deposit</button></label>` +
      // Only what can be done now: deposit, then borrow, then repay.
      (coll > 0 ? `<label class="field"><input id="bor" type="number" placeholder="0" min="0" step="any" aria-label="${c.debt} to borrow" /><span>${c.debt}</span><button class="btn" id="bbor">Borrow</button></label>` : "") +
      (debtUsd > 0 ? `<label class="field"><input id="rep" type="number" placeholder="0" min="0" step="any" aria-label="${c.debt} to repay" /><span>${c.debt}</span><button class="btn" id="brep">Repay</button></label>` : "") +
      (coll > 0 ? `<button class="btn primary" id="b140">Borrow to health 1.40</button>` : "")
    : `<label class="field"><input id="dep" type="number" value="${c.fundAmount}" min="1" aria-label="XLM to deposit" /><span>XLM</span></label>
       <button class="btn primary" id="bopen">Deposit and mint xBTC to health 1.40</button>`;
  el.innerHTML = `
    ${poolPanel(s, p)}
    <h3>Shield ${link(shield)} ${l ? status(l, s.trigger) : ""}</h3>
    ${gauge(h?.hf, true)}
    ${l?.oldEngine ? `<div class="row"><span class="muted">This Shield uses an earlier rescue engine.</span><button class="btn primary" id="upengine">Update protection</button></div>` : ""}
    <div class="grid">
      <div class="stat"><small>Collateral value</small><b>$${fmt(coll)}</b></div>
      <div class="stat"><small>Debt</small><b>${debtText}</b></div>
      <div class="stat"><small>If liquidated</small><b class="s-danger">−${liq}</b></div>
      <div class="stat"><small>If rescued</small><b class="s-safe">≤ ${pct(s.maxFee, 0)}, all included</b></div>
    </div>
    <div class="actions">${actions}</div>
    <div id="trial" class="trial"></div>`;
  if (l && h && debtUsd > 0) renderTrial(l, s);
  for (const [id, v] of Object.entries(typed)) {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (v !== undefined && input) input.value = v;
  }
  if (focused && typed[focused] !== undefined) document.getElementById(focused)?.focus();
  const up = document.getElementById("upengine");
  if (up) up.onclick = () => act("Updating your protection", () => call(shield, "set_engine", { engine: NL.ENGINE }));
  const amount = (id: string) => BigInt(Math.round(Number(($(id) as HTMLInputElement).value) * ONE));
  /** The amount typed, refused in plain words when the wallet does not hold it. */
  const payable = async (id: "dep" | "rep") => {
    const [token, name, digits] = id === "dep" ? [p === "B" ? NL.CETES : NL.XLM, c.coll, 2] : [p === "C" ? NL.XBTC : NL.USDC, c.debt, 6];
    const want = amount(id);
    if (want <= 0n) throw new Error("enter an amount first");
    const held = await balance(token, me);
    if (held >= want) return want;
    if (id === "dep" && held === 0n) throw new Error(`you have no ${name} yet. Click "${c.fund}" above, then Deposit`);
    throw new Error(`you have ${fmt(held, digits)} ${name}. Enter a smaller amount`);
  };

  if (p === "C") {
    // xBTC to mint so that health = 1.40: collateral value x cf / 1.40 - current debt value, in BTC.
    const xbtcFor140 = async (extraXlm: bigint) => {
      const px = await equitxPrices();
      const cur = await health(shield).catch(() => undefined);
      const collUsd = (cur ? Number(cur.collateral) / ONE : 0) + (Number(extraXlm) / ONE) * px.xlm * cf;
      const debtNow = cur ? Number(cur.liability) / ONE : 0;
      return BigInt(Math.floor(((collUsd / 1.4 - debtNow) / px.btc) * ONE * 0.999));
    };
    if (!opened) {
      $("bopen").onclick = () =>
        act("Opening your xBTC loan", async () => {
          const xlmIn = await payable("dep");
          const debt = await xbtcFor140(xlmIn);
          if (debt <= 0n) throw new Error("deposit more XLM");
          await call(shield, "open", { collateral: xlmIn, debt });
        });
      return;
    }
    $("bdep").onclick = () => act("Depositing XLM", async () => call(shield, "add_collateral", { amount: await payable("dep") }));
    $("bbor").onclick = () => act("Minting xBTC", () => call(shield, "borrow", { amount: amount("bor") }));
    $("brep").onclick = () => act("Repaying xBTC", async () => call(shield, "repay", { amount: await payable("rep") }));
    $("b140").onclick = () =>
      act("Borrowing to health 1.40", async () => {
        const more = await xbtcFor140(0n);
        if (more <= 0n) throw new Error("already at or under health 1.40");
        await call(shield, "borrow", { amount: more });
      });
    return;
  }
  const borrowUsdc = async (amount: bigint) => {
    await readyForTokens(); // Varial must accept USDC before receiving it
    return call(shield, "borrow", { amount });
  };
  $("bdep").onclick = () =>
    act(`Depositing ${c.coll}`, async () => call(shield, "deposit_collateral", { amount: await payable("dep") }));
  if (!(coll > 0)) return;
  $("bbor").onclick = () => act("Borrowing USDC", () => borrowUsdc(amount("bor")));
  if (debtUsd > 0) $("brep").onclick = () => act("Repaying", async () => call(shield, "repay", { amount: await payable("rep") }));
  borrowTo = async (target) => {
    const cur = await health(shield);
    if (!cur || cur.collateral === 0n) throw new Error(`deposit ${c.coll} first`);
    // health = collateral / liability  ->  extra liability for the target, then x l_factor = USDC
    const extraLiab = Number(cur.collateral) / target - Number(cur.liability);
    const usdc = BigInt(Math.floor(extraLiab * lf * 0.999));
    if (usdc <= 0n) throw new Error(`already at or under health ${target.toFixed(2)}`);
    await borrowUsdc(usdc);
  };
  $("b140").onclick = () => act("Borrowing to health 1.40", () => borrowTo!(1.4));
}

/** Borrow on the Blend loan shown in "My loan" until its health is at the target. */
let borrowTo: ((target: number) => Promise<void>) | undefined;

/** "Sleep test": the visitor drops the price, then watches the guardian rescue their loan. Pool A only (XLM → USDC). */
function renderTrial(l: Loan, s: State) {
  const el = document.getElementById("trial");
  if (!el) return;
  if (l.pool !== "A") return void (el.innerHTML = `<p class="muted">Want to see a rescue? The price drop test is on <a href="#loan/A">XLM → USDC</a>.</p>`);
  if (l.oldEngine) return;
  const d = diary.get(l.id);
  const hf = Number(l.h!.hf) / ONE, low = hf * (s.drop ? 1 : DROP);
  let next: string;
  if (d?.on) next = `<p class="now"><span class="live">Guardian</span> ${d.now}</p>`;
  else if (low <= 1.01) next = `<p class="muted">XLM −24 % would bring you to health ${low.toFixed(2)}, too low to rescue. Repay or deposit first, up to health 1.40.</p>`;
  else next = `<div class="row"><button class="btn danger" id="sleep">Simulate a price drop</button><span class="muted">XLM −24 % for 10 minutes, on testnet. ${low < s.trigger ? "Nothing to sign." : "Your loan is too safe to need a rescue: you first borrow a little more (one signature)."}</span></div>`;
  el.innerHTML = `<h3>Sleep test</h3>
    ${d ? `<ol>${d.lines.map((x) => `<li><time>${x.at.toTimeString().slice(0, 8)}</time><span>${x.text}${x.tx ? ` <a href="https://stellar.expert/explorer/testnet/tx/${x.tx}" target="_blank" rel="noopener">transaction ↗</a>` : ""}</span></li>`).join("")}</ol>` : `<p>Drop the price, keep this page open and touch nothing. The guardian finds a rescuer for your loan in one or two minutes.</p>`}
    ${next}`;
  const watch = () => sleepTest(l, s, openPledges, () => renderTrial(last?.loans.find((x) => x.id === l.id) ?? l, last ?? s), () => void refresh());
  const b = document.getElementById("sleep");
  // One button for every case: a drop may already run (another visitor's), and the loan may be too safe to need a rescue.
  if (b) b.onclick = () => act("Dropping the XLM price", async () => {
    const left = await dropLeft();
    if (left && left < 150) throw new Error(`a price drop is ending. Try again in ${minutes(left)}`);
    const now = await health(l.id);
    if (now && (Number(now.hf) / ONE) * (left ? 1 : DROP) >= s.trigger) await borrowTo!(left ? 1.4 * DROP : 1.4); // 1.40 at the live price
    await watch();
  });
}

/** Passkey errors in plain words, with the way out. */
async function passkey<T>(what: "create" | "find", fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    console.error(e);
    const text = `${e?.message ?? ""} ${e?.cause?.message ?? ""}`;
    if (what === "create") {
      if (/registration failed/i.test(text)) throw new Error("no passkey was created (window closed, or no Windows Hello, Face ID or fingerprint on this device)");
      if (/authentication failed/i.test(text)) {
        throw new Error(
          savedByMicrosoft(lastCreated)
            ? "the passkey was saved in Microsoft Password Manager, which could not sign with it. Try again and save it with Windows Hello (this device) instead"
            : "the passkey was created, but the second window (the first signature) did not finish. Click \"Create passkey wallet\" again",
        );
      }
      throw e;
    }
    const saved = localStorage.getItem(KEY_ID);
    const unknown = /Could not resolve a wallet/i.test(text);
    if (unknown || (/authentication failed/i.test(text) && !(saved && isKnown(saved)))) {
      // Dead end: forget it, so only "Create passkey wallet" is offered.
      localStorage.removeItem(KEY_ID);
      if (unknown) {
        await recallWallet();
        if (localStorage.getItem(KEY_ID)) throw new Error("that passkey is not the one of your NeverLiq wallet. Click \"Reconnect\" and choose the most recent one named NeverLiq");
      }
      throw new Error(`${unknown ? "this passkey has no NeverLiq wallet in this browser" : "your passkey is not on this device"}. Click "Create passkey wallet": it is free and takes a few seconds`);
    }
    if (/authentication failed/i.test(text)) throw new Error("the passkey window was closed. Click \"Reconnect\" to try again");
    throw e;
  }
}

async function createWallet() {
  const then = nextPage();
  await ensureFeePayer();
  // No authenticatorAttachment: the browser and its user choose where the passkey is kept (this device, a
  // password manager, a phone, a security key).
  const created = await passkey("create", () =>
    kit.createWallet("NeverLiq", `NeverLiq ${new Date().toISOString().slice(0, 16)}`, {
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    }),
  );
  const res = await submitXdr(created.signedTx);
  await kit.confirmWalletCreation(created, res.hash);
  // The passkey has just signed the wallet's creation and the kit has checked it on-chain: connect without
  // asking for a third window (kit.connectWallet would). Later visits go through the full check.
  kit.wallet = new PasskeyClient({ contractId: created.contractId, rpcUrl: RPC_URL, networkPassphrase: PASSPHRASE });
  kit.keyId = created.keyIdBase64;
  localStorage.setItem(KEY_ID, created.keyIdBase64);
  wallet = created.contractId;
  leaveVarial();
  // Fresh wallets get test XLM right away, so the demo flows.
  await fundWallet(wallet, 5000);
  location.hash = then;
}

async function connect() {
  // Ask for one precise passkey only if we know where it is. Otherwise let the browser show the ones it has:
  // asking for a missing one only opens a "use your phone" window that leads nowhere.
  const saved = localStorage.getItem(KEY_ID);
  const c = await passkey("find", () => kit.connectWallet(saved && isKnown(saved) ? { keyId: saved } : {}));
  localStorage.setItem(KEY_ID, c.keyIdBase64);
  wallet = c.contractId;
  leaveVarial();
}

/** Build a call, sign the wallet's authorization with the passkey, submit. */
async function walletCall(contractId: string, fn: string, args: Record<string, unknown>) {
  const tx = await build(contractId, fn, args);
  await kit.sign(tx);
  return submitAssembled(tx);
}

// ---------------------------------------------------------------- market

/** Someone else's loan at risk: the way to the rescuer's page, where one rescues with their own wallet. */
const YOURSELF = `<a class="btn primary" href="#rescuer">Rescue it yourself</a>`;

function rescueAction(l: Loan, s: State): string {
  const q = l.q;
  if (l.oldEngine) return l.mine ? `<a class="btn sm" href="#loan/${l.pool}">Update protection</a>` : "";
  if (!l.auction) {
    if (!l.h || Number(l.h.hf) / ONE >= s.trigger) return "";
    return l.mine
      ? `<button class="btn primary" data-open="${l.id}">Open rescue auction</button>`
      : `${YOURSELF} <button class="btn sm" data-open="${l.id}">Only open the auction</button>`;
  }
  if (!q) return "";
  const fee = BigInt(q.fee);
  if (l.pool === "C") {
    // The vault holds USDC: an xBTC holder rescues pool C (demo rescuer on the dev server).
    return isLocal
      ? `<button class="btn good" data-rescue-xbtc="${l.id}">Rescue with xBTC</button>`
      : `<span class="wait">open to any xBTC holder</span>`;
  }
  const debt = BigInt(q.debt_repaid);
  const pledge = s.pledges.find((p) => p.capacity >= debt && fee >= pledgeFee(p, debt));
  if (pledge) {
    // A backer's pledge (Trustless Work escrow) is ready at this fee.
    return `<button class="btn good" data-pledge="${pledge.escrow}" data-shield="${l.id}">Rescue with a pledge</button>` +
      (fee >= s.vaultMin ? ` <button class="btn" data-rescue="${l.id}">Vault</button>` : "");
  }
  if (fee >= s.vaultMin) return `<button class="btn good" data-rescue="${l.id}">Rescue with the Vault</button>`;
  // Pledges and the vault only step in from their minimum fee: show when, not a button that fails.
  const when = (min: bigint) => Number((min - fee + s.step - 1n) / s.step) * 5;
  const next = s.pledges
    .filter((p) => p.capacity >= debt)
    .map((p) => pledgeFee(p, debt))
    .filter((f) => f < s.vaultMin)
    .sort((a, b) => Number(a - b))[0];
  return next
    ? `${l.mine ? "" : YOURSELF}<div class="wait">Pledge at ${pct(next)} in ~${when(next)} s<br>Vault at ${pct(s.vaultMin, 0)} in ~${when(s.vaultMin)} s</div>`
    : `${l.mine ? "" : YOURSELF}<div class="wait">Vault steps in at ${pct(s.vaultMin, 0)}<br>in ~${when(s.vaultMin)} s</div>`;
}

function renderMarket(s: State) {
  const rows = s.loans.map((l) => {
    const p = POOLS[l.pool];
    let auction = `<span class="muted">—</span>`;
    if (l.auction && l.q) {
      const fee = BigInt(l.q.fee), cap = BigInt(l.q.fee_cap);
      const w = cap > 0n ? Number((fee * 100n) / cap) : 0;
      auction = `<b>${pct(fee)}</b> <span class="muted">/ cap ${pct(cap)}</span>
        <div class="feebar"><i style="width:${w}%"></i></div>
        <small>repay ${fmt(l.q.debt_repaid, l.pool === "C" ? 7 : 2)} ${p.debt} → ${fmt(l.q.collateral_out)} ${p.coll}</small>`;
    }
    return `<tr>
      <td><div class="asset">${pair(p.coll, p.debt)}<div>${l.label}${l.mine ? ` <span class="tag">you</span>` : ""} ${status(l, s.trigger)}<small>${kindTag(p.kind)} ${p.coll} → ${p.debt} · ${p.name} · ${link(l.id)}</small></div></div></td>
      <td>${gauge(l.h?.hf)}</td>
      <td>${auction}</td>
      <td class="act">${rescueAction(l, s)}</td></tr>`;
  });
  $("market").innerHTML = `
    <div class="tbl"><table><tr><th>Loan</th><th>Health · price</th><th>Auction fee</th><th></th></tr>${rows.join("")}
      <tr class="soon"><td><div class="asset">${pair("NVDA", "USDC")}<div>NVDA stock pool <span class="pill s-soon">coming soon</span><small>${kindTag("stock")} NVDA → USDC · priced on-chain by the price robot</small></div></div></td>
        <td>${nvdaCell(s)}</td><td><span class="muted">—</span></td><td></td></tr></table></div>
    <p class="note">Anyone can open an auction for a loan under health ${s.trigger.toFixed(2)}. The fee starts at 0 % and rises
      every ledger (~5 s) until a rescuer accepts: pledges from their own minimum, the Vault from ${pct(s.vaultMin, 0)}.
      NeverLiq adds ${pct(s.protocolFee)}, only when a loan is rescued. The total is capped at ${pct(s.maxFee, 0)} and at half of what
      a liquidation would cost (Blend: liquidation bonus; EquitX: all collateral above the debt, ${penalty("C", s)}).</p>
    <p class="subline earned">NeverLiq earned so far: <b>${fmt(s.treasury.xlm, 2)} XLM</b> + <b>${fmt(s.treasury.cetes, 2)} CETES</b> · treasury ${link(NL.TREASURY)}</p>`;
  document.querySelectorAll<HTMLButtonElement>("[data-open]").forEach(
    (b) =>
      (b.onclick = () =>
        act("Opening the auction", () =>
          explain(ENGINE_ERRORS, async () => submitAssembled(await build(NL.ENGINE, "open", { shield: b.dataset.open }))),
        )),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-rescue]").forEach(
    (b) =>
      (b.onclick = () =>
        act("Vault rescue", () =>
          explain(VAULT_ERRORS, async () => submitAssembled(await build(NL.VAULT, "rescue", { shield: b.dataset.rescue }))),
        )),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-pledge]").forEach(
    (b) =>
      (b.onclick = () =>
        act("Pledge rescue (Trustless Work escrow released)", () =>
          explain(PLEDGE_ERRORS, async () =>
            submitAssembled(await build(NL.PLEDGE_DESK, "rescue", { escrow: b.dataset.pledge, shield: b.dataset.shield })),
          ),
        )),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-rescue-xbtc]").forEach(
    (b) =>
      (b.onclick = () =>
        act("xBTC rescue", async () => {
          const r = await fetch(`/api/rescue-xbtc?shield=${b.dataset.rescueXbtc}`, { method: "POST" });
          const j = await r.json();
          if (!j.ok) throw new Error(j.error);
        })),
  );
}

// ---------------------------------------------------------------- vault

function renderVault(s: State) {
  const v = s.vault;
  const price = v.shares ? Number(v.value) / Number(v.shares) : undefined;
  const days = s.yields.since ? (Date.now() - s.yields.since.getTime()) / 86_400_000 : undefined;
  const real = price !== undefined && days !== undefined ? realizedApr(price, days) : undefined;
  const growth = price !== undefined ? price - 1 : undefined;
  const fees = earned(s.yields.rescues, NL.VAULT);
  const window = days === undefined ? "" : days < 30 ? `since launch, ${days < 1 ? `${Math.max(1, Math.round(days * 24))} h` : `${days.toFixed(1)} days`} ago` : `annualized over ${days.toFixed(1)} days`;
  $("vault").innerHTML = `
    <div class="kpis">
      <div class="kpi"><small>Total value</small><b>$${fmt(v.value)}</b></div>
      <div class="kpi"><small>Share price</small><b>${price === undefined ? "—" : price.toFixed(4)}</b></div>
      <div class="kpi"><small>Yield earned <span class="tag">real</span></small><b class="${(real ?? growth ?? 0) < 0 ? "warn" : ""}">${real !== undefined ? apr(real) : growth !== undefined ? (growth >= 0 ? "+" : "") + apr(growth) : "—"}</b><small>${window}</small></div>
      <div class="kpi"><small>Rescue fees earned</small><b>${fmt(fees.usdc, 2)} USDC</b><small>${fees.count} rescue${fees.count === 1 ? "" : "s"}${fees.count ? `, average fee ${pct(fees.avgFee)}` : ""}</small></div>
      <div class="kpi"><small>Steps in from</small><b>${pct(s.vaultMin, 0)}</b></div>
    </div>
    <p class="note"><b>Not a promised rate.</b> The vault earns only when it rescues a loan (a fee of ${pct(s.vaultMin, 0)} to ${pct(s.maxFee - s.protocolFee)} on the debt it repays),
      so its yield depends on how often prices fall. The collateral it receives moves with its market price until it is sold.
      "Yield earned" is the share price growth since the first deposit${s.yields.since ? ` (${s.yields.since.toISOString().slice(0, 10)})` : ""}, shown per year only after 30 days of history.
      On testnet the price drops are simulated, so it says nothing about a future yield.</p>
    <div class="tbl"><table>
      <tr><th>Asset</th><th>Held</th><th>Where it comes from</th></tr>
      <tr><td><div class="asset">${coin("USDC")}USDC</div></td><td>${fmt(v.usdc)}</td><td class="muted">Depositors; spent on rescues</td></tr>
      <tr><td><div class="asset">${coin("XLM")}XLM ${kindTag("crypto")}</div></td><td>${fmt(v.xlm)}</td><td class="muted">Collateral received from rescues, valued with Reflector</td></tr>
      <tr><td><div class="asset">${coin("CETES")}CETES ${kindTag("bond")}</div></td><td>${fmt(v.cetes)}</td><td class="muted">Collateral received from rescues, valued with Reflector</td></tr>
    </table></div>
    <p class="note">Depositors pool USDC. The vault rescues loans once the auction fee reaches ${pct(s.vaultMin, 0)},
      so cheaper rescuers get the first chance, and it never uses more than half of its USDC on one loan.
      Its yield is the rescue fees. Vault ${link(NL.VAULT)} · Engine ${link(NL.ENGINE)} · Price adapter ${link(NL.ORACLE_ID)}</p>`;
}

// ---------------------------------------------------------------- pledges

function renderPledges(s: State) {
  const total = s.pledges.reduce((a, p) => a + p.capacity, 0n);
  const backers = earned(s.yields.rescues, NL.PLEDGE_DESK);
  const rows = s.pledges
    .map(
      (p) => `<tr>
        <td><div class="asset">${coin("USDC")}<div>Escrow ${link(p.escrow)}<small>Trustless Work · single release</small></div></div></td>
        <td>${link(p.backer)}</td><td><b>${fmt(p.capacity)}</b> USDC</td><td>from ${pct(p.minFee)}</td>
        <td><span class="pill s-safe">locked</span></td></tr>`,
    )
    .join("");
  $("pledges").innerHTML = `
    <div class="kpis">
      <div class="kpi"><small>Open pledges</small><b>${s.pledges.length}</b></div>
      <div class="kpi"><small>Ready for rescues</small><b>${fmt(total)} USDC</b></div>
      <div class="kpi"><small>Fees earned by backers <span class="tag">real</span></small><b>${fmt(backers.usdc, 2)} USDC</b><small>${backers.count} rescue${backers.count === 1 ? "" : "s"} funded${backers.count ? `, average fee ${pct(backers.avgFee)}` : ""}</small></div>
      <div class="kpi"><small>Escrow fee</small><b>0.3 %</b></div>
    </div>
    <p class="note"><b>What a backer earns:</b> each rescue pays the fee reached in the auction (at least the backer's own minimum, at most ${pct(s.maxFee - s.protocolFee)})
      on the debt repaid, received as collateral. Money waits in the escrow between rescues and earns nothing there: the return depends on how many loans need rescuing.</p>
    ${s.pledges.length
      ? `<div class="tbl"><table><tr><th>Escrow</th><th>Backer</th><th>Ready</th><th>Rescues</th><th>Status</th></tr>${rows}</table></div>`
      : `<div class="empty"><b>No open pledge</b><span class="muted">Open the first one from <a href="#rescuer">Become a rescuer</a>.</span></div>`}
    <ol class="steps">
      <li><span class="n">1</span><b>Lock</b><span>A backer funds a <a href="https://www.trustlesswork.com" target="_blank" rel="noopener">Trustless Work</a> escrow with USDC.</span></li>
      <li><span class="n">2</span><b>Check</b><span>NeverLiq accepts it only if the roles lock the money for rescues.</span></li>
      <li><span class="n">3</span><b>Rescue</b><span>At the backer's fee, the milestone is approved, the escrow released, the loan saved.</span></li>
      <li><span class="n">4</span><b>Get paid</b><span>The backer receives the collateral × (1 + fee), or takes the pledge back.</span></li>
    </ol>
    <p class="note">Pledge desk ${link(NL.PLEDGE_DESK)}</p>`;
}

// ---------------------------------------------------------------- demo

function setupDemo() {
  if (!isLocal) return;
  document.querySelectorAll<HTMLButtonElement>("[data-shock]").forEach(
    (b) =>
      (b.onclick = () =>
        act(`Demo shock ${b.dataset.shock} ${b.dataset.bps === "0" ? "reset" : "−24 %"}`, async () => {
          const r = await fetch(`/api/shock?asset=${b.dataset.shock}&bps=${b.dataset.bps}`, { method: "POST" });
          const j = await r.json();
          if (!j.ok) throw new Error(j.error);
        })),
  );
}

// ---------------------------------------------------------------- loop

/** The last state read, to redraw "My loan" at once when the pool changes. */
let last: State | undefined;

let drawn = 0, asked = 0;
async function refresh() {
  const turn = ++asked;
  renderWalletBar();
  void refreshRealPools(); // shown at the next refresh, the page never waits for mainnet
  try {
    const [s] = await Promise.all([loadState(), renderPrices()]);
    if (turn < drawn) return; // a slower, older reading must not replace a newer one
    drawn = turn;
    last = s;
    renderDiscover(s);
    renderOverview(s);
    renderMarket(s);
    renderVault(s);
    renderPledges(s);
    renderRescuer(s).catch(console.error);
    await renderLoan(s);
  } catch (e) {
    console.error(e);
  }
  if (busy) document.querySelectorAll("button").forEach((b) => (b.disabled = true));
}

$("links").innerHTML = `Pools ${link(NL.POOL_A, "A")} · ${link(NL.POOL_B, "B")} · ${link(NL.XBTC, "C (xBTC)")} · Engine ${link(NL.ENGINE)}`;
setupRescuer({
  act, explain, link, pair, pools: POOLS,
  errors: { engine: ENGINE_ERRORS, vault: VAULT_ERRORS, pledge: PLEDGE_ERRORS },
  passkey: () => wallet,
  leavePasskey,
  passkeyCall: walletCall,
  openPasskey: () => (localStorage.getItem(KEY_ID) ? connect() : createWallet()),
});
setupShell();
setupDemo();
await recallWallet();
refresh();
setInterval(() => !busy && refresh(), 10_000);

// Phones show each table row as a card: every cell needs the name of its column.
new MutationObserver(() => {
  for (const table of document.querySelectorAll("main table")) {
    const names = [...table.querySelectorAll("th")].map((th) => th.firstChild?.textContent?.trim() ?? "");
    for (const tr of table.querySelectorAll("tr")) {
      let i = 0;
      for (const td of tr.querySelectorAll("td")) {
        td.dataset.col = td.colSpan > 1 ? "" : (names[i] ?? "");
        i += td.colSpan;
      }
    }
  }
}).observe(document.querySelector("main")!, { childList: true, subtree: true });
