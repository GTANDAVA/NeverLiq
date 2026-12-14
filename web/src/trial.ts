// "Simulate a price drop": what a visitor needs to see a rescue alone, with no key of ours.
//   - the drop itself: contracts/price-drop, open to anyone, XLM −24 % for 10 minutes, then it ends by itself;
//   - the guardian in this page: same rules as robots/guardian.mjs, it calls functions open to anyone;
//   - a neighbour's loan, for a rescuer who finds every loan safe.
// The throwaway fee payer of this browser pays for all of it. The visitor signs nothing.
import { Asset, BASE_FEE, Keypair, Operation, TransactionBuilder, type contract } from "@stellar/stellar-sdk";
import { decide } from "../../robots/decide.mjs";
import { NL, ONE, PASSPHRASE, build, deployShield, fmt, prepare, read, send, server, submitAssembled } from "./chain";
import type { Pledge } from "./pledges";
import type { Loan, State } from "./main";

/** Health × this, once XLM is 24 % lower. */
export const DROP = 0.76;
const big = (v: unknown) => BigInt(v as string);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the drop

/** Seconds left of the running drop, 0 if the price is the live one. */
export async function dropLeft(): Promise<number> {
  const until = Number(await read(NL.PRICE_DROP, "until"));
  return until ? Math.min(600, Math.max(1, Math.round(until - Date.now() / 1000))) : 0; // this clock may be a little off
}
export const minutes = (s: number) => (s >= 60 ? `${Math.ceil(s / 60)} min` : `${s} s`);

async function startDrop(loans: Loan[]) {
  // An auction left open by an earlier drop would start at its maximum reward: close it first.
  for (const l of loans.filter((l) => l.auction && l.h && Number(l.h.hf) / ONE >= 1.1)) {
    await submitAssembled(await build(NL.ENGINE, "cancel", { shield: l.id })).catch(() => {});
  }
  await submitAssembled(await build(NL.PRICE_DROP, "drop"));
}

// ---------------------------------------------------------------- the guardian, in this page

type Line = { at: Date; text: string; tx?: string };
/** What the guardian did for one loan. Kept while the page is open. */
export const diary = new Map<string, { lines: Line[]; now: string; on: boolean }>();

/** XLM falls, then the guardian works alone on this loan. Returns once the price is down; the rest goes on by itself. */
export async function sleepTest(l: Loan, s: State, pledges: () => Promise<Pledge[]>, paint: () => void, done: () => void) {
  const left = await dropLeft();
  if (!left) await startDrop(s.loans);
  const d = { lines: [{ at: new Date(), text: `${left ? "XLM is 24 % down" : "XLM falls 24 %"}. You sleep, the guardian watches.` }] as Line[], now: "Checking your loan…", on: true };
  diary.set(l.id, d);
  void guard(l.id, d, pledges, paint)
    .catch((e) => { d.now = `The guardian stopped: ${e?.message ?? e}`; })
    .finally(() => { d.on = false; paint(); done(); });
}

async function guard(shield: string, d: { lines: Line[]; now: string }, pledges: () => Promise<Pledge[]>, paint: () => void) {
  const say = (text: string, tx?: string) => { d.lines.push({ at: new Date(), text, tx }); d.now = ""; paint(); };
  const hf = (h: any) => (Number(h.hf) / ONE).toFixed(2);
  let failures = 0;
  for (const end = Date.now() + 8 * 60_000; Date.now() < end; await wait(3000)) {
    try {
      const [h, since] = await Promise.all([read(NL.ENGINE, "health", { shield }), read(NL.ENGINE, "auction", { shield })]);
      const auction = since !== undefined && since !== null;
      const q = auction ? await read(NL.ENGINE, "quote", { shield }).catch(() => undefined) : undefined;
      const [settings, limits, cash, open] = await Promise.all([
        read(NL.ENGINE, "settings"), read(NL.VAULT, "limits"), read(NL.USDC, "balance", { id: NL.VAULT }), pledges(),
      ]);
      const quote = q && { debt_repaid: big(q.debt_repaid), fee: big(q.fee) };
      const what = decide({ hf: big(h.hf), auction, quote, debtIsUsdc: true }, {
        trigger: big(settings.trigger_hf), vaultMin: big(limits.min_fee), vaultShare: big(limits.max_share), vaultCash: big(cash),
        pledges: open.map((p) => ({ ...p, amount: (p.capacity * 10_000n) / 9_970n })),
      });
      if (what.do === "open") {
        await submitAssembled(await build(NL.ENGINE, "open", { shield }));
        say(`Health ${hf(h)}: the guardian opens an auction. The reward starts at 0 %.`);
      } else if (what.do === "pledge" || what.do === "vault") {
        const r: any = what.do === "pledge"
          ? await submitAssembled(await build(NL.PLEDGE_DESK, "rescue", { escrow: what.escrow, shield }))
          : await submitAssembled(await build(NL.VAULT, "rescue", { shield }));
        const after = await read(NL.ENGINE, "health", { shield });
        const by = what.do === "pledge" ? "a backer's pledge" : "the Rescue Vault";
        return say(`Rescued by ${by} at ${fmt(big(r.value.fee) * 100n)} %: ${fmt(r.value.debt_repaid)} USDC repaid, health ${hf(h)} → ${hf(after)}. You did nothing.`, r.hash);
      } else if (what.do === "cancel" || what.do === "nothing") {
        if (auction) await submitAssembled(await build(NL.ENGINE, "cancel", { shield })).catch(() => {});
        return say(`Health ${hf(h)}: your loan is safe, nothing to rescue.`);
      } else {
        d.now = quote ? `Reward ${fmt(quote.fee * 100n)} %, rising. Rescuers step in from 1 %.` : "Waiting for the auction…";
        paint();
      }
      failures = 0;
    } catch (e) {
      console.error(e); // often: another guardian was faster, the next check reads the new state
      if (++failures >= 8) throw e;
    }
  }
  say("No rescue in 8 minutes: open the Rescue market to see why.");
}

// ---------------------------------------------------------------- a loan to rescue

const NEIGHBOUR = "neverliq:neighbour";
/** The loan opened for this rescuer, if any. */
export const neighbour = () => localStorage.getItem(`${NEIGHBOUR}:${NL.POOL_A.slice(-6)}`) ?? undefined;

/** Make sure a loan is at risk for the rescuer: open a neighbour's if none would be, then drop the price. */
export async function loanToRescue(s: State) {
  const left = await dropLeft();
  if (left && left < 240) throw new Error(`a price drop is ending. Try again in ${minutes(left)}`);
  const after = (l: Loan) => (Number(l.h!.hf) / ONE) * (left ? 1 : DROP);
  const ready = s.loans.some((l) => !l.mine && !l.oldEngine && l.pool === "A" && l.h && after(l) < s.trigger && after(l) > 1.01);
  if (!ready) localStorage.setItem(`${NEIGHBOUR}:${NL.POOL_A.slice(-6)}`, await openNeighbour(left > 0, s));
  if (!left) await startDrop(s.loans);
}

/** A loan like any other, owned by a throwaway testnet account: 3,000 XLM, health 1.40 (or 1.06 if the price is already down). */
async function openNeighbour(down: boolean, s: State): Promise<string> {
  const kp = Keypair.random(), me = kp.publicKey();
  if (!(await fetch(`https://friendbot.stellar.org/?addr=${me}`)).ok) throw new Error("friendbot did not answer, try again");
  const sign = async (add: (t: TransactionBuilder) => TransactionBuilder, contractCall: boolean) => {
    const raw = add(new TransactionBuilder(await server.getAccount(me), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })).setTimeout(120).build();
    const tx = contractCall ? await prepare(raw) : raw;
    tx.sign(kp);
    return send(tx);
  };
  const call = async (id: string, fn: string, args: Record<string, unknown>) => {
    const draft = (await build(id, fn, args)) as contract.AssembledTransaction<any>;
    const { func } = draft.built!.operations[0] as Operation.InvokeHostFunction;
    return sign((t) => t.addOperation(Operation.invokeHostFunction({ func, auth: [] })), true);
  };
  const [shield] = await Promise.all([
    deployShield(me, "A"),
    sign((t) => t.addOperation(Operation.changeTrust({ asset: new Asset("USDC", NL.ADMIN) })), false),
  ]);
  await call(shield, "deposit_collateral", { amount: 3000n * BigInt(ONE) });
  const h = await read(NL.ENGINE, "health", { shield });
  const lf = s.yields.pools?.A?.usdcLFactor ?? 0.75; // liability = debt / this
  const debt = (Number(h.collateral) / (down ? 1.06 : 1.4)) * lf * 0.999;
  await call(shield, "borrow", { amount: BigInt(Math.floor(debt)) });
  return shield;
}
