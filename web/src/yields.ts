// Yields shown in the app, all read on-chain, none promised:
//   - Blend pool rates (borrow and deposit APR) from the pool's own reserve data and rate curve;
//   - what rescuers actually earned, from the engine's rescue_done events;
//   - the Vault's realized yield, from its share price since its first deposit.
import { nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";

const S7 = 10_000_000;
const S12 = 1_000_000_000_000;

export type Rates = { borrowApr: number; supplyApr: number; util: number };

type ReserveConfig = { util: number; r_base: number; r_one: number; r_two: number; r_three: number };
type ReserveData = { b_rate: bigint | string; d_rate: bigint | string; b_supply: bigint | string; d_supply: bigint | string; ir_mod: bigint | string };

/**
 * Blend v2 interest curve (pool/src/pool/interest.rs): three slopes around the target utilization and 95 %,
 * scaled by the reactive rate modifier. Depositors receive the borrow rate x utilization, minus the backstop's share.
 */
export function blendRates(config: ReserveConfig, data: ReserveData, bstopRate: number): Rates {
  const n = (v: bigint | string | number) => Number(v);
  const supplied = (n(data.b_supply) * n(data.b_rate)) / S12;
  const borrowed = (n(data.d_supply) * n(data.d_rate)) / S12;
  const util = supplied > 0 ? borrowed / supplied : 0;
  const target = config.util / S7;
  const [base, one, two, three] = [config.r_base, config.r_one, config.r_two, config.r_three].map((r) => r / S7);
  const mod = n(data.ir_mod) / S7;
  let borrowApr: number;
  if (util <= target) borrowApr = ((util / target) * one + base) * mod;
  else if (util <= 0.95) borrowApr = (((util - target) / (0.95 - target)) * two + one + base) * mod;
  else borrowApr = ((util - 0.95) / 0.05) * three + (two + one + base) * mod;
  return { borrowApr, supplyApr: borrowApr * util * (1 - bstopRate / S7), util };
}

export type Rescue = { shield: string; rescuer: string; fee: bigint; debtRepaid: bigint; at: Date; tx: string;
  /** Done with a pledge: who locked the money, and how much was in the escrow. */
  pledge?: { backer: string; amount: bigint } };

type Raw = { topic: xdr.ScVal[]; value: xdr.ScVal; at: Date; tx: string };
const cache = new Map<string, { cursor?: string; events: Raw[] }>();
const cursorLedger = (c: string) => Number(BigInt(c.split("-")[0]) >> 32n);

/**
 * A contract's events named `name` still kept by the RPC (testnet keeps about 7 days). The RPC scans
 * about 10,000 ledgers per request, so the first call walks the window with the cursor and later calls
 * only read what is new.
 */
async function contractEvents(server: rpc.Server, id: string, name: string): Promise<Raw[]> {
  const key = `${id}:${name}`;
  const seen = cache.get(key) ?? { events: [] };
  cache.set(key, seen);
  const info = await server.getLatestLedger();
  const topic = nativeToScVal(name, { type: "symbol" }).toXDR("base64");
  let cursor = seen.cursor;
  for (let page = 0; page < 30; page++) {
    const r: any = await server.getEvents({
      ...(cursor ? { cursor } : { startLedger: Math.max(1, info.sequence - 115_000) }),
      filters: [{ type: "contract", contractIds: [id], topics: [[topic, "**"]] }],
      limit: 200,
    } as any);
    for (const e of r.events) seen.events.push({ topic: e.topic, value: e.value, at: new Date(e.ledgerClosedAt), tx: e.txHash });
    const done = r.cursor === cursor || cursorLedger(r.cursor) >= info.sequence - 1;
    cursor = r.cursor;
    if (done) break;
  }
  seen.cursor = cursor;
  return seen.events;
}

/** Every rescue the engine made in that window: who rescued, at what fee, how much debt. */
export async function rescueHistory(server: rpc.Server, engine: string, pledgeDesk: string): Promise<Rescue[]> {
  const [done, opened, used] = await Promise.all([
    contractEvents(server, engine, "rescue_done"),
    contractEvents(server, pledgeDesk, "pledged"),
    contractEvents(server, pledgeDesk, "pledge_used"),
  ]);
  // The engine only sees the pledge desk: the same transaction says which escrow paid, so whose money it was.
  const escrows = new Map(opened.map((e) => {
    const v = scValToNative(e.value);
    return [scValToNative(e.topic[1]), { backer: String(v.backer), amount: BigInt(v.amount) }];
  }));
  const pledges = new Map(used.map((e) => [e.tx, escrows.get(scValToNative(e.topic[1]))]));
  return done.map((e) => {
    const v = scValToNative(e.value);
    return {
      shield: scValToNative(e.topic[1]),
      rescuer: scValToNative(e.topic[2]),
      fee: BigInt(v.fee),
      debtRepaid: BigInt(v.debt_repaid),
      at: e.at,
      tx: e.tx,
      pledge: pledges.get(e.tx),
    };
  });
}

/** When the Vault received its first deposit, if the RPC still keeps it. */
export async function firstDeposit(server: rpc.Server, vault: string): Promise<Date | undefined> {
  return (await contractEvents(server, vault, "deposited"))[0]?.at;
}
/** Fees a rescuer earned: debt repaid x fee (both 7 decimals), in the debt's units. */
export const feeEarned = (r: Rescue) => (r.debtRepaid * r.fee) / BigInt(S7);

/** Realized yearly yield from a share price that started at 1, over `days`; undefined below 30 days (too short to annualize honestly). */
export function realizedApr(sharePrice: number, days: number): number | undefined {
  if (!(days >= 30) || !(sharePrice > 0)) return undefined;
  return (sharePrice - 1) * (365 / days);
}

/** Yearly rate with interest compounded every day: what lending apps show as APY. */
export const toApy = (apr: number | undefined) => (apr === undefined ? undefined : (1 + apr / 365) ** 365 - 1);
