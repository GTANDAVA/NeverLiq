import { Buffer } from "buffer";
(globalThis as any).Buffer ??= Buffer;

import { PasskeyKit } from "passkey-kit";
import { IndexedDBStorage } from "passkey-kit/storage";
import {
  NL, PASSPHRASE, RPC_URL, ONE, fmt, read, build, submitAssembled, submitXdr,
  deployShield, fundWallet, ensureFeePayer,
} from "./chain";

// ---------------------------------------------------------------- setup

const WALLET_WASM = "97ce047884106b1c6c3bb40b8973cc48db1c4dad95c9e20462bf2c701daa764e"; // Passkey Kit, testnet
const kit = new PasskeyKit({
  rpcUrl: RPC_URL,
  networkPassphrase: PASSPHRASE,
  walletWasmHash: WALLET_WASM,
  storage: new IndexedDBStorage(),
});

const $ = (id: string) => document.getElementById(id)!;
const KEY_ID = "neverliq:key-id";
const shieldKey = (w: string) => `neverliq:shield:${w}`;
const explorer = (id: string) => `https://stellar.expert/explorer/testnet/contract/${id}`;
const short = (id: string) => `${id.slice(0, 5)}…${id.slice(-4)}`;
const link = (id: string, label = short(id)) => `<a class="mono" href="${explorer(id)}" target="_blank">${label}</a>`;

let wallet: string | undefined;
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

// ---------------------------------------------------------------- prices

const ASSETS = [
  { name: "XLM", id: NL.XLM },
  { name: "USDC", id: NL.USDC },
  { name: "CETES", id: NL.CETES, note: "MXN" },
];

async function renderPrices() {
  const parts = await Promise.all(
    ASSETS.map(async (a) => {
      try {
        const [p, shock] = await Promise.all([
          read(NL.ORACLE_ID, "lastprice", { asset: { tag: "Stellar", values: [a.id] } }),
          read<number>(NL.ORACLE_ID, "shock", { asset: a.id }).catch(() => 0),
        ]);
        const age = Math.round(Date.now() / 1000 - Number(p.timestamp));
        const s = Number(shock) > 0 ? ` · demo shock −${Number(shock) / 100}%` : "";
        return `<span class="pill${s ? " shock" : ""}" title="Reflector ${a.note ?? a.name}, ${age}s old">${a.name} <b>$${fmt(p.price, 4)}</b>${s}</span>`;
      } catch {
        return `<span class="pill">${a.name} n/a</span>`;
      }
    }),
  );
  // Pool C (EquitX) reads BTC and XLM by symbol through its own adapter.
  const btc = await read(NL.ORACLE_C, "lastprice", { asset: { tag: "Other", values: ["BTC"] } })
    .then((p: any) => `<span class="pill" title="Reflector BTC, used by EquitX xBTC (pool C)">BTC <b>$${fmt(p.price, 0)}</b></span>`)
    .catch(() => `<span class="pill">BTC n/a</span>`);
  const xlmC = await read<number>(NL.ORACLE_C, "shock", { asset: NL.XLM }).catch(() => 0);
  const shockC = Number(xlmC) > 0 ? `<span class="pill shock">pool C XLM · demo shock −${Number(xlmC) / 100}%</span>` : "";
  $("prices").innerHTML = `<span class="muted">Reflector</span> ${parts.join("")}${btc}${shockC}`;
}

// ---------------------------------------------------------------- wallet

async function balance(token: string, who: string): Promise<bigint> {
  try {
    return BigInt(await read(token, "balance", { id: who }));
  } catch {
    return 0n;
  }
}

async function renderWallet() {
  const el = $("wallet");
  if (!wallet) {
    const saved = localStorage.getItem(KEY_ID);
    el.innerHTML = `
      <p class="muted">No seed phrase, no extension: your wallet is a Stellar smart contract unlocked by your device's passkey (Face ID, fingerprint, PIN).</p>
      <div class="row">
        <button id="create">Create passkey wallet</button>
        <button id="connect" class="ghost">${saved ? "Reconnect my wallet" : "Connect existing wallet"}</button>
      </div>`;
    $("create").onclick = () => act("Creating your passkey wallet", createWallet);
    $("connect").onclick = () => act("Connecting", connect);
    return;
  }
  const [xlm, usdc] = await Promise.all([balance(NL.XLM, wallet), balance(NL.USDC, wallet)]);
  el.innerHTML = `
    <div class="grid">
      <div class="stat"><span>Wallet</span><b>${link(wallet)}</b></div>
      <div class="stat"><span>XLM</span><b>${fmt(xlm)}</b></div>
      <div class="stat"><span>USDC</span><b>${fmt(usdc)}</b></div>
    </div>
    <div class="row">
      <button id="fund" class="ghost">Get 5,000 test XLM</button>
      <button id="logout" class="ghost">Disconnect</button>
    </div>`;
  $("fund").onclick = () => act("Sending 5,000 test XLM", () => fundWallet(wallet!, 5000));
  $("logout").onclick = () => {
    kit.disconnect();
    wallet = undefined;
    refresh();
  };
}

async function createWallet() {
  await ensureFeePayer();
  const created = await kit.createWallet("NeverLiq", `NeverLiq ${new Date().toISOString().slice(0, 16)}`);
  const res = await submitXdr(created.signedTx);
  await kit.confirmWalletCreation(created, res.hash);
  const c = await kit.connectWallet({ keyId: created.keyIdBase64 });
  localStorage.setItem(KEY_ID, c.keyIdBase64);
  wallet = c.contractId;
  // Fresh wallets get test XLM right away, so the demo flows.
  await fundWallet(wallet, 5000);
}

async function connect() {
  const saved = localStorage.getItem(KEY_ID) ?? undefined;
  const c = await kit.connectWallet(saved ? { keyId: saved } : {});
  localStorage.setItem(KEY_ID, c.keyIdBase64);
  wallet = c.contractId;
}

/** Build a call, sign the wallet's authorization with the passkey, submit. */
async function walletCall(contractId: string, fn: string, args: Record<string, unknown>) {
  const tx = await build(contractId, fn, args);
  await kit.sign(tx);
  return submitAssembled(tx);
}

// ---------------------------------------------------------------- loan

type Health = { collateral: bigint; liability: bigint; hf: bigint; liq_premium: bigint };

async function health(shield: string): Promise<Health | undefined> {
  try {
    return await read<Health>(NL.ENGINE, "health", { shield });
  } catch {
    return undefined;
  }
}

function hfView(hf: bigint | undefined) {
  if (hf === undefined || hf > 1000n * BigInt(ONE)) return `<span class="hf good">∞</span>`;
  const v = Number(hf) / ONE;
  const cls = v >= 1.25 ? "good" : v >= 1.1 ? "warn" : "bad";
  const pct = Math.max(0, Math.min(100, ((v - 1) / 0.6) * 100));
  const color = cls === "good" ? "var(--good)" : cls === "warn" ? "var(--warn)" : "var(--bad)";
  return `<span class="hf ${cls}">${v.toFixed(3)}</span><div class="bar"><i style="width:${pct}%;background:${color}"></i></div>`;
}

async function renderLoan() {
  const el = $("loan");
  if (!wallet) {
    el.innerHTML = `<p class="muted">Create your wallet first.</p>`;
    return;
  }
  const shield = localStorage.getItem(shieldKey(wallet));
  if (!shield) {
    el.innerHTML = `
      <p class="muted">A <b>Shield</b> is your own small contract that holds your Blend position.
        You alone can deposit, borrow, repay and withdraw. The NeverLiq engine can do one thing only:
        let a rescuer repay part of your debt when you are at risk, within a capped fee.</p>
      <button id="mkshield">Create my Shield</button>`;
    $("mkshield").onclick = () =>
      act("Creating your Shield", async () => {
        const id = await deployShield(wallet!);
        localStorage.setItem(shieldKey(wallet!), id);
      });
    return;
  }
  const h = await health(shield);
  const coll = h ? (Number(h.collateral) / 0.75) : 0;
  const debt = h ? (Number(h.liability) * 0.75) : 0;
  el.innerHTML = `
    <div class="grid">
      <div class="stat"><span>Shield</span><b>${link(shield)}</b></div>
      <div class="stat"><span>Collateral value</span><b>$${fmt(coll)}</b></div>
      <div class="stat"><span>Debt</span><b>${fmt(debt)} USDC</b></div>
      <div class="stat"><span>Health (rescue &lt; 1.10, liquidation &lt; 1.00)</span>${hfView(h?.hf)}</div>
    </div>
    <div class="row">
      <input id="dep" type="number" value="4000" min="1" /> <button id="bdep">Deposit XLM</button>
      <input id="bor" type="number" value="" placeholder="USDC" min="1" /> <button id="bbor">Borrow USDC</button>
      <button id="b140" class="ghost">Borrow to health 1.40</button>
    </div>
    <div class="row" style="margin-top:.6rem">
      <input id="rep" type="number" value="" placeholder="USDC" min="1" /> <button id="brep" class="ghost">Repay USDC</button>
    </div>`;
  const amount = (id: string) => BigInt(Math.round(Number(($(id) as HTMLInputElement).value) * ONE));
  $("bdep").onclick = () =>
    act("Depositing XLM", () => walletCall(shield, "deposit_collateral", { amount: amount("dep") }));
  $("bbor").onclick = () => act("Borrowing USDC", () => walletCall(shield, "borrow", { amount: amount("bor") }));
  $("brep").onclick = () => act("Repaying", () => walletCall(shield, "repay", { amount: amount("rep") }));
  $("b140").onclick = () =>
    act("Borrowing to health 1.40", async () => {
      const cur = await health(shield);
      if (!cur || cur.collateral === 0n) throw new Error("deposit XLM first");
      // health = collateral / liability  ->  extra liability for 1.40, then x0.75 (l_factor) = USDC
      const extraLiab = Number(cur.collateral) / 1.4 - Number(cur.liability);
      const usdc = BigInt(Math.floor(extraLiab * 0.75 * 0.999));
      if (usdc <= 0n) throw new Error("already at or under health 1.40");
      await walletCall(shield, "borrow", { amount: usdc });
    });
}

// ---------------------------------------------------------------- market

const ENGINE_ERRORS: Record<number, string> = {
  1: "this loan is not at risk (health is above 1.10)",
  2: "an auction is already open for this loan",
  6: "no fresh Reflector price right now, try again in a minute",
};
const VAULT_ERRORS: Record<number, string> = {
  4: "the auction fee is still under the vault's 1 % minimum, wait a few seconds",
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

async function renderMarket() {
  const shields = [
    { label: "Demo loan · XLM (pool A)", id: NL.SHIELD_A },
    { label: "Demo loan · CETES (pool B)", id: NL.SHIELD_B },
    { label: "Demo loan · xBTC on EquitX (pool C)", id: NL.SHIELD_C, xbtc: true },
  ] as { label: string; id: string; xbtc?: boolean }[];
  // Every Shield created in this browser, even before the passkey reconnects.
  for (const k of Object.keys(localStorage).filter((k) => k.startsWith("neverliq:shield:"))) {
    const mine = wallet !== undefined && k === shieldKey(wallet);
    shields.unshift({ label: mine ? "Your loan · XLM" : "Loan from this browser · XLM", id: localStorage.getItem(k)! });
  }
  const [settings, limits, pledges] = await Promise.all([
    read(NL.ENGINE, "settings").catch(() => undefined),
    read(NL.VAULT, "limits").catch(() => undefined),
    openPledges().catch(() => [] as Pledge[]),
  ]);
  const minFee = limits ? BigInt(limits.min_fee) : 100_000n; // vault minimum fee, 7 decimals
  const step = settings ? BigInt(settings.fee_step) : 5_000n; // fee rise per ledger (~5 s)
  const trigger = settings ? Number(settings.trigger_hf) / ONE : 1.1;

  const rows = await Promise.all(
    shields.map(async (s) => {
      const [h, auction] = await Promise.all([
        health(s.id),
        read(NL.ENGINE, "auction", { shield: s.id }).catch(() => undefined),
      ]);
      const hf = h ? Number(h.hf) / ONE : Infinity;
      let status = `<span class="muted">safe</span>`;
      let action = "";
      if (auction !== undefined && auction !== null) {
        const q = await read(NL.ENGINE, "quote", { shield: s.id }).catch(() => undefined);
        const unit = s.xbtc ? "xBTC" : "USDC";
        status = q
          ? `auction open · fee <b>${fmt(BigInt(q.fee) * 100n, 2)} %</b> (cap ${fmt(BigInt(q.fee_cap) * 100n, 2)} %)<br><span class="muted">repay ${fmt(q.debt_repaid, s.xbtc ? 7 : 2)} ${unit} → get ${fmt(q.collateral_out)} XLM${s.xbtc ? "" : " / collateral"}</span>`
          : "auction open";
        if (s.xbtc) {
          // The vault holds USDC: an xBTC holder rescues pool C (demo rescuer on the dev server).
          action = location.hostname === "localhost" || location.hostname === "127.0.0.1"
            ? `<button class="good" data-rescue-xbtc="${s.id}">Rescue with xBTC</button>`
            : `<span class="muted">open to any xBTC holder</span>`;
        } else if (q && pledges.find((p) => BigInt(q.fee) >= p.minFee && p.capacity >= BigInt(q.debt_repaid))) {
          // A backer's pledge (Trustless Work escrow) is ready at this fee.
          const p = pledges.find((p) => BigInt(q.fee) >= p.minFee && p.capacity >= BigInt(q.debt_repaid))!;
          action = `<button class="good" data-pledge="${p.escrow}" data-shield="${s.id}">Rescue with a pledge</button>`;
          if (BigInt(q.fee) >= minFee) action += ` <button class="good" data-rescue="${s.id}">Vault</button>`;
        } else if (q && BigInt(q.fee) < minFee) {
          // Pledges and the vault only step in from their minimum fee: show when, not a button that fails.
          const when = (min: bigint) => Number((min - BigInt(q.fee) + step - 1n) / step) * 5;
          const pledge = pledges
            .filter((p) => p.minFee < minFee && p.capacity >= BigInt(q.debt_repaid))
            .sort((a, b) => Number(a.minFee - b.minFee))[0];
          action = pledge
            ? `<span class="muted">Pledge steps in at ${fmt(pledge.minFee * 100n, 2)} % in ~${when(pledge.minFee)} s<br>Vault at ${fmt(minFee * 100n, 0)} % in ~${when(minFee)} s</span>`
            : `<span class="muted">Vault steps in at ${fmt(minFee * 100n, 0)} %<br>in ~${when(minFee)} s</span>`;
        } else {
          action = `<button class="good" data-rescue="${s.id}">Rescue with the Vault</button>`;
        }
      } else if (h && hf < trigger) {
        status = `<span class="hf bad">at risk</span>`;
        action = `<button data-open="${s.id}">Open rescue auction</button>`;
      }
      return `<tr><td>${s.label}<br>${link(s.id)}</td><td>${hfView(h?.hf)}</td><td>${status}</td><td>${action}</td></tr>`;
    }),
  );
  $("market").innerHTML = `
    <p class="muted">Anyone can open an auction for a loan under health ${trigger.toFixed(2)}. The fee starts at 0 % and rises
      every ledger (~5 s) until a rescuer accepts. It is capped at 5 % and at half of what a liquidation would cost
      (Blend: liquidation bonus; EquitX: the borrower loses all collateral, about 10 % above the debt).</p>
    <table><tr><th>Loan</th><th>Health</th><th>Status</th><th></th></tr>${rows.join("")}</table>`;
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

async function renderVault() {
  const [value, shares, usdc, xlm, cetes, limits] = await Promise.all([
    read(NL.VAULT, "total_value").catch(() => 0n),
    read(NL.VAULT, "total_shares").catch(() => 0n),
    balance(NL.USDC, NL.VAULT),
    balance(NL.XLM, NL.VAULT),
    balance(NL.CETES, NL.VAULT),
    read(NL.VAULT, "limits").catch(() => undefined),
  ]);
  $("vault").innerHTML = `
    <p class="muted">Depositors pool USDC. The vault rescues loans automatically once the auction fee reaches
      ${limits ? fmt(BigInt(limits.min_fee) * 100n, 0) : "1"} % and keeps the collateral it receives, valued with Reflector.</p>
    <div class="grid">
      <div class="stat"><span>Total value</span><b>$${fmt(value)}</b></div>
      <div class="stat"><span>USDC</span><b>${fmt(usdc)}</b></div>
      <div class="stat"><span>XLM received</span><b>${fmt(xlm)}</b></div>
      <div class="stat"><span>CETES received</span><b>${fmt(cetes)}</b></div>
      <div class="stat"><span>Share price</span><b>${shares ? (Number(value) / Number(shares)).toFixed(4) : "—"}</b></div>
    </div>
    <span class="muted">Vault ${link(NL.VAULT)} · Engine ${link(NL.ENGINE)} · Price adapter ${link(NL.ORACLE_ID)}</span>`;
}

// ---------------------------------------------------------------- pledges

type Pledge = { escrow: string; backer: string; minFee: bigint; capacity: bigint };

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

async function renderPledges() {
  const pledges = await openPledges();
  const total = pledges.reduce((s, p) => s + p.capacity, 0n);
  const rows = pledges
    .map(
      (p) =>
        `<tr><td>${link(p.escrow)}</td><td>${link(p.backer)}</td><td>${fmt(p.capacity)} USDC</td><td>from ${fmt(p.minFee * 100n, 2)} %</td></tr>`,
    )
    .join("");
  $("pledges").innerHTML = `
    <p class="muted">A backer promises to rescue a loan and proves it: their USDC sits in a
      <a href="https://www.trustlesswork.com" target="_blank" rel="noopener">Trustless Work</a> escrow that only NeverLiq can release,
      and only to rescue a loan. Pledges step in from their own minimum fee (often below the vault's 1 %);
      the backer receives the collateral. A backer can take the pledge back at any time.</p>
    <div class="grid">
      <div class="stat"><span>Open pledges</span><b>${pledges.length}</b></div>
      <div class="stat"><span>Ready for rescues</span><b>${fmt(total)} USDC</b></div>
    </div>
    ${pledges.length ? `<table><tr><th>Escrow</th><th>Backer</th><th>Ready</th><th>Rescues</th></tr>${rows}</table>` : ""}
    <span class="muted">Pledge desk ${link(NL.PLEDGE_DESK)}</span>`;
}

// ---------------------------------------------------------------- demo

function setupDemo() {
  if (!["localhost", "127.0.0.1"].includes(location.hostname)) return;
  $("demo-card").hidden = false;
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

async function refresh() {
  await Promise.all([renderPrices(), renderWallet(), renderLoan(), renderMarket(), renderVault(), renderPledges()]).catch(console.error);
  if (busy) document.querySelectorAll("button").forEach((b) => (b.disabled = true));
}

$("links").innerHTML = `Pools ${link(NL.POOL_A, "A")} ${link(NL.POOL_B, "B")} ${link(NL.XBTC, "C (xBTC)")}`;
setupDemo();
refresh();
setInterval(() => !busy && refresh(), 10_000);
