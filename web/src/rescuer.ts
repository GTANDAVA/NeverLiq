// "Become a rescuer": the rescuer's point of view. Rescue now with their own wallet, or lock USDC and sleep.
import { NL, ONE, build, ensureFeePayer, fmt, read, server, submitAssembled } from "./chain";
import { acceptTokens, connectVarial, varialCall } from "./varial";
import { escrowCost, openPledge } from "./pledges";
import { loanToRescue } from "./trial";
import type { Loan, State } from "./main";

type Deps = {
  act: (label: string, fn: () => Promise<unknown>) => Promise<void>;
  explain: <T>(codes: Record<number, string>, fn: () => Promise<T>) => Promise<T>;
  errors: { engine: Record<number, string>; vault: Record<number, string>; pledge: Record<number, string> };
  /** The passkey wallet, if connected. */
  passkey: () => string | undefined;
  leavePasskey: () => void;
  passkeyCall: (id: string, fn: string, args: Record<string, unknown>) => Promise<unknown>;
  openPasskey: () => Promise<unknown>;
  link: (id: string, label?: string) => string;
  pair: (a: string, b: string) => string;
  pools: Record<"A" | "B" | "C", { coll: string; debt: string }>;
};
let d: Deps;

const $ = (id: string) => document.getElementById(id)!;
const input = (id: string) => BigInt(Math.round(Number(($(id) as HTMLInputElement).value || 0) * ONE));
const pct = (v: bigint) => `${fmt(v * 100n)} %`;
const VARIAL = "neverliq:varial";

// ---------------------------------------------------------------- the user's wallet, one for the whole site

let varial: string | undefined = localStorage.getItem(VARIAL) ?? undefined;
/** The wallet in use, on every page: Varial or the passkey wallet, one at a time. */
export const account = () => varial ?? d.passkey();

/** A call authorized by the user, with the wallet in use. */
export const call = (id: string, fn: string, args: Record<string, unknown>) =>
  varial ? varialCall(varial, id, fn, args) : d.passkeyCall(id, fn, args);

const balance = (token: string, id: string) => read(token, "balance", { id }).then(BigInt).catch(() => 0n);

export const isVarial = () => varial !== undefined;
export const walletName = () => (varial ? "Varial (ex-Freighter)" : "Passkey wallet");

export async function useVarial() {
  varial = await connectVarial();
  localStorage.setItem(VARIAL, varial);
  d.leavePasskey();
}

export function leaveVarial() {
  varial = undefined;
  localStorage.removeItem(VARIAL);
}

/** Varial accounts accept the test tokens once, before receiving them. The passkey wallet has nothing to do. */
export const readyForTokens = async () => void (varial && (await acceptTokens(varial)));

/** The same choice on "My loan" and "Become a rescuer". */
export function walletChoice(el: HTMLElement) {
  el.innerHTML = `<div class="empty"><b>Choose your wallet</b>
    <span class="muted"><b>Passkey wallet</b>: nothing to install, Face ID, fingerprint or PIN.</span>
    <span class="muted"><b>Varial (ex-Freighter)</b>: the Stellar browser extension.</span>
    <div class="row"><button class="btn primary" data-use="passkey">Passkey wallet</button><button class="btn" data-use="varial">Varial (ex-Freighter)</button></div>
    <span class="muted">Testnet only, free test money.</span></div>`;
  wireChoice(el);
}

/** The button that changes wallet, on both pages. */
export const switchWallet = () =>
  varial
    ? `<button class="btn" data-use="passkey">Use a passkey wallet instead</button>`
    : `<button class="btn" data-use="varial">Use Varial (ex-Freighter) instead</button>`;

export function wireChoice(el: HTMLElement) {
  el.querySelectorAll<HTMLButtonElement>("[data-use]").forEach((b) => (b.onclick = () =>
    b.dataset.use === "varial" ? d.act("Connecting Varial", useVarial) : d.act("Connecting your passkey wallet", d.openPasskey)));
}

async function getTestUsdc() {
  const me = account()!;
  await ensureFeePayer();
  await readyForTokens();
  await d.explain({ 1: "this wallet already received its test USDC" }, async () =>
    submitAssembled(await build(NL.USDC_TAP, "drip", { to: me })));
}

// ---------------------------------------------------------------- rescue now

/**
 * The rescuer pays the debt with their own tokens: first they let the engine take at most this much
 * (an allowance), then they accept the offer. The collateral arrives in the same transaction.
 */
async function rescueNow(l: Loan, cap: bigint) {
  const me = account()!;
  await allowPayment(l, me);
  await d.explain({ ...d.errors.engine, 3: "someone rescued this loan before you" }, () =>
    call(NL.ENGINE, "accept", { shield: l.id, rescuer: me, max_fee: cap }));
}

/**
 * Start the auction, and let the engine take the payment right away: the reward grows meanwhile, and "Rescue"
 * is then a single signature.
 */
async function start(l: Loan) {
  const me = account();
  if (me && l.pool !== "C" && (await balance(NL.USDC, me)) === 0n) throw new Error("this wallet has no USDC yet. Click \"Get 1,000 test USDC\" first");
  await d.explain(d.errors.engine, async () => submitAssembled(await build(NL.ENGINE, "open", { shield: l.id })));
  if (!me || l.pool === "C") return;
  try {
    await allowPayment(l, me);
  } catch (e: any) {
    throw new Error(`the auction is running, but the payment is not allowed yet (${e?.message ?? e}). Click Rescue to go on`);
  }
}

/** Let the engine take this rescue's payment, if it cannot yet. */
async function allowPayment(l: Loan, me: string) {
  const token = l.pool === "C" ? NL.XBTC : NL.USDC;
  const unit = d.pools[l.pool].debt;
  await readyForTokens();
  const q = await read(NL.ENGINE, "quote", { shield: l.id });
  const debt = BigInt(q.debt_repaid);
  const have = await balance(token, me);
  if (have < debt) throw new Error(`you need ${fmt(debt, l.pool === "C" ? 6 : 2)} ${unit}, this wallet holds ${fmt(have, l.pool === "C" ? 6 : 2)}`);
  const allowed = await read(token, "allowance", { from: me, spender: NL.ENGINE }).then(BigInt).catch(() => 0n);
  if (allowed < debt) {
    const { sequence } = await server.getLatestLedger();
    // 3 % more than the debt now: it moves a little with the price. Lasts about 1 h 20.
    await call(token, "approve", { from: me, spender: NL.ENGINE, amount: (debt * 103n) / 100n,
      // USDC (classic asset contract) and xBTC name this field differently.
      expiration_ledger: sequence + 1000, live_until_ledger: sequence + 1000 });
  }
}

// ---------------------------------------------------------------- page

/** No wallet yet: the button says so and leads to the choice, at the top of the page. */
const CONNECT = "Connect a wallet first";
const needsWallet = () => {
  if (account()) return false;
  $("rescuer").scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
};

const OPEN = new Map<string, Loan>();
/** The auctions on screen: between two reads of the chain, the reward is moved forward one step per ledger. */
const LIVE = new Map<string, { debt: bigint; fee: bigint; cap: bigint; step: bigint; at: number; dec: number; unit: string }>();

function paintLive() {
  for (const [id, a] of LIVE) {
    const el = document.querySelector<HTMLElement>(`.offer[data-live="${id}"]`);
    if (!el) continue;
    const steps = BigInt(Math.floor((Date.now() - a.at) / 5000));
    const fee = a.fee + steps * a.step > a.cap ? a.cap : a.fee + steps * a.step;
    const gain = `${fmt((a.debt * fee) / BigInt(ONE), a.dec)} ${a.unit}`;
    el.querySelector("[data-gain]")!.textContent = `+${gain}`;
    el.querySelector("[data-fee]")!.textContent = `${pct(fee)}, ${fee < a.cap ? "rising" : "the maximum"}`;
    const b = el.querySelector<HTMLButtonElement>("[data-offer]")!;
    if (account()) b.textContent = `Rescue, earn ${gain}`;
  }
}

function renderOffers(s: State) {
  const me = account();
  const offers = s.loans.filter((l) => !l.oldEngine && l.h && Number(l.h.hf) / ONE < s.trigger);
  // A loan we could not read is not a safe loan: say so instead of "Every loan is safe".
  const unread = s.loans.filter((l) => !l.oldEngine && !l.h).length;
  OPEN.clear();
  LIVE.clear();
  for (const l of offers) OPEN.set(l.id, l);
  // Where the rescuer is: before the auction, or in it (they may rescue at any moment).
  const running = offers.some((l) => l.q);
  $("path").hidden = !offers.length;
  $("path").innerHTML = ["Start the auction", "Watch your reward grow", "Rescue when it suits you"]
    .map((t, i) => `<li class="${running ? (i ? "now" : "done") : i ? "" : "now"}"><span>${i + 1}</span>${t}</li>`).join("");
  $("offers").innerHTML = offers.length
    ? offers.map((l) => {
        const p = d.pools[l.pool];
        const dec = l.pool === "C" ? 6 : 2;
        const name = `<div class="asset">${d.pair(p.coll, p.debt)}<div>${p.coll} → ${p.debt}<small>health ${(Number(l.h!.hf) / ONE).toFixed(3)}${l.mine ? " · your own loan" : ""} · ${d.link(l.id)}</small></div></div>`;
        if (!l.q) return `<div class="offer">${name}<span class="muted grow">At risk. Start the auction: your reward begins at 0 % and grows every 5 seconds.</span><button class="btn primary" data-offer-open="${l.id}">Start the auction</button></div>`;
        const debt = BigInt(l.q.debt_repaid), fee = BigInt(l.q.fee);
        LIVE.set(l.id, { debt, fee, cap: BigInt(l.q.fee_cap), step: s.step, at: Date.now(), dec, unit: p.debt });
        return `<div class="offer" data-live="${l.id}">${name}
          <div class="stat"><small>You pay</small><b>${fmt(debt, dec)} ${p.debt}</b></div>
          <div class="stat"><small>You receive</small><b>${fmt(l.q.collateral_out)} ${p.coll}</b></div>
          <div class="stat"><small>Your reward</small><b class="s-safe" data-gain></b><small data-fee></small></div>
          <button class="btn good" data-offer="${l.id}">${me ? "Rescue" : CONNECT}</button>
          <p class="hint"><b>${me ? "You can rescue now." : "Connect a wallet, then rescue when you want."}</b> ${fee < BigInt(l.q.fee_cap) ? `Your reward grows every 5 seconds, up to ${pct(BigInt(l.q.fee_cap))}.` : "Your reward is at its maximum."} Wait too long, and someone else takes it.</p></div>`;
      }).join("")
    : unread
    ? `<div class="empty"><b>Reading the loans…</b><span class="muted">${unread} of ${s.loans.length} not read yet. The page tries again every 10 seconds.</span></div>`
    : `<div class="empty"><b>Every loan is safe</b><span class="muted">An offer appears here as soon as a loan goes under health ${s.trigger.toFixed(2)}.</span>
      <button class="btn danger" id="drop">Simulate a price drop</button><span class="muted">XLM −24 % for 10 minutes, on testnet. A loan to rescue appears in under a minute.</span></div>`;
  const drop = document.getElementById("drop");
  if (drop) drop.onclick = () => d.act("Preparing a loan at risk", () => loanToRescue(s));
  document.querySelectorAll<HTMLButtonElement>("[data-offer-open]").forEach((b) => (b.onclick = () =>
    d.act("Starting the auction", () => start(OPEN.get(b.dataset.offerOpen!)!))));
  paintLive();
  document.querySelectorAll<HTMLButtonElement>("[data-offer]").forEach((b) => (b.onclick = () =>
    needsWallet() || d.act("Rescuing the loan", () => rescueNow(OPEN.get(b.dataset.offer!)!, s.maxFee))));
}

async function renderAccount() {
  const me = account();
  const el = $("rescuer");
  if (!me) return walletChoice(el);
  const [usdc, xbtc, xlm, got] = await Promise.all([
    balance(NL.USDC, me), balance(NL.XBTC, me), balance(NL.XLM, me),
    read<boolean>(NL.USDC_TAP, "claimed", { to: me }).catch(() => true),
  ]);
  if (account() !== me) return;
  el.innerHTML = `<h3>${walletName()} <span class="tag">rescuer</span></h3>
    <div class="grid">
      <div class="stat"><small>Address</small><b>${d.link(me)}</b></div>
      <div class="stat"><small>USDC</small><b id="r-usdc">${fmt(usdc)}</b></div>
      <div class="stat"><small>XLM</small><b>${fmt(xlm)}</b></div>
      ${xbtc > 0n ? `<div class="stat"><small>xBTC</small><b>${fmt(xbtc, 6)}</b></div>` : ""}
    </div>
    <div class="row">${got ? "" : `<button class="btn primary" id="r-tap">Get 1,000 test USDC</button>`}
      ${switchWallet()}</div>`;
  document.getElementById("r-tap")?.addEventListener("click", () => void d.act("Sending 1,000 test USDC", getTestUsdc));
  wireChoice(el);
}

async function renderLocked(s: State) {
  const me = account();
  const price = s.vault.shares ? Number(s.vault.value) / Number(s.vault.shares) : 1;
  const shares = me ? await read(NL.VAULT, "shares_of", { user: me }).then(BigInt).catch(() => 0n) : 0n;
  if (account() !== me) return;
  $("v-mine").innerHTML = shares > 0n
    ? `<span>In the Vault: <b>$${fmt(Number(shares) * price)}</b></span><button class="btn sm" id="v-out">Take it back</button>`
    : "";
  const out = document.getElementById("v-out");
  if (out) out.onclick = () => d.act("Taking your Vault share back", async () => {
    await readyForTokens();
    await d.explain(d.errors.vault, () => call(NL.VAULT, "withdraw", { to: me, shares }));
  });
  const mine = s.pledges.filter((p) => p.backer === me);
  $("p-mine").innerHTML = mine.map((p) => `<span>${d.link(p.escrow)} <b>${fmt(p.capacity)}</b> USDC from ${pct(p.minFee)}</span><button class="btn sm" data-unpledge="${p.escrow}">Take it back</button>`).join("");
  document.querySelectorAll<HTMLButtonElement>("[data-unpledge]").forEach((b) => (b.onclick = () =>
    d.act("Taking your pledge back", () => d.explain(d.errors.pledge, () => call(NL.PLEDGE_DESK, "cancel", { escrow: b.dataset.unpledge })))));
  $("v-in").textContent = me ? "Lock in the Vault" : CONNECT;
  $("p-in").textContent = me ? "Lock a pledge" : CONNECT;

  const done = (s.yields.rescues ?? []).filter((r) => r.rescuer === me || (me && r.pledge?.backer === me)).reverse();
  $("r-history").hidden = !done.length;
  const poolOf = new Map(s.loans.map((l) => [l.id, l.pool]));
  $("r-list").innerHTML = `<table><tr><th>When</th><th>Loan</th><th>You repaid</th><th>Reward</th><th></th></tr>${done.slice(0, 8).map((r) => {
    const pool = poolOf.get(r.shield) ?? "A", p = d.pools[pool], dec = pool === "C" ? 6 : 2;
    const gain = (r.debtRepaid * r.fee) / BigInt(ONE) - (r.pledge ? escrowCost(r.pledge.amount) : 0n); // what you keep
    return `<tr><td>${r.at.toISOString().slice(0, 16).replace("T", " ")} UTC</td><td>${p.coll} → ${p.debt}${r.pledge ? ` <span class="tag">your pledge</span>` : ""}</td><td>${fmt(r.debtRepaid, dec)} ${p.debt}</td>
      <td><b class="${gain < 0n ? "s-danger" : "s-safe"}">${gain < 0n ? "−" : "+"}${fmt(gain < 0n ? -gain : gain, dec)} ${p.debt}</b> <span class="muted">${pct(r.fee)}${r.pledge ? `, escrow cost paid` : ""}</span></td>
      <td class="act"><a href="https://stellar.expert/explorer/testnet/tx/${r.tx}" target="_blank" rel="noopener">transaction ↗</a></td></tr>`;
  }).join("")}</table>`;
}

/** The last state read, to redo the two examples while the rescuer types. */
let seen: State | undefined;

/** Vault or pledge: the same lines on both sides, with what each would earn on a rescue of the amount typed. */
function paintChoice() {
  if (!seen) return;
  const one = BigInt(ONE), { vaultMin, vault } = seen;
  const rows = (list: [string, string][]) => list.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
  const example = (rescue: bigint, gain: bigint, when: string) =>
    `<span>Example: a rescue of $${fmt(rescue, 0)}</span><b class="${gain < 0n ? "s-danger" : "s-safe"}">${gain < 0n ? "−" : "+"}$${fmt(gain < 0n ? -gain : gain)}</b><span>${when}</span>`;

  const v = input("v-amount");
  $("v-facts").innerHTML = rows([
    ["Reward", "Shared between depositors"],
    ["Steps in", `Last, from ${pct(vaultMin)}`],
    ["Works for", "Many rescues"],
    ["Cost", "None"],
  ]);
  // One rescue takes at most half of the pot.
  const pot = vault.value + v, half = (vault.usdc + v) / 2n, size = v < half ? v : half;
  $("v-example").innerHTML = v > 0n ? example(size, (((size * vaultMin) / one) * v) / pot, "each time") : "";

  const p = input("p-amount"), fee = input("p-fee") / 100n, cost = escrowCost(p > 0n ? p : 0n);
  const even = fee > 0n ? (cost * one) / fee : 0n;
  $("p-facts").innerHTML = rows([
    ["Reward", "100 % for you"],
    ["Steps in", fee < vaultMin ? `First, from ${pct(fee)}` : `After the Vault, from ${pct(fee)}`],
    ["Works for", "One rescue"],
    ["Cost", p > 0n && fee > 0n ? `$${fmt(cost)}, so you profit from a rescue of $${fmt(even, 0)}` : "0.3 % of the amount"],
  ]);
  $("p-example").innerHTML = p > 0n && fee > 0n ? example(p - cost, ((p - cost) * fee) / one - cost, "once") : "";
}

export function setupRescuer(deps: Deps) {
  d = deps;
  setInterval(paintLive, 1000);
  $("v-amount").oninput = $("p-amount").oninput = $("p-fee").oninput = paintChoice;
  $("v-in").onclick = () => needsWallet() || d.act("Locking your USDC in the Vault", async () => {
    const amount = input("v-amount"), me = account()!;
    if (amount <= 0n) throw new Error("type an amount");
    if ((await balance(NL.USDC, me)) < amount) throw new Error("this wallet does not hold enough USDC");
    await d.explain(d.errors.vault, () => call(NL.VAULT, "deposit", { from: me, amount }));
  });
  $("p-in").onclick = () => needsWallet() || d.act("Locking your USDC in a pledge", async () => {
    const amount = input("p-amount"), fee = input("p-fee") / 100n, me = account()!;
    if (amount <= 0n) throw new Error("type an amount");
    if (fee <= 0n || fee > 475_000n) throw new Error("choose a reward between 0.01 and 4.75 %");
    if ((await balance(NL.USDC, me)) < amount) throw new Error("this wallet does not hold enough USDC");
    await d.explain(d.errors.pledge, () => openPledge(me, amount, fee, call));
  });
}

export async function renderRescuer(s: State) {
  seen = s;
  paintChoice();
  renderOffers(s);
  await Promise.all([renderAccount(), renderLocked(s)]);
}
