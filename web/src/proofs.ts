// Rescues made on testnet, with their transaction hash. The RPC only keeps about 7 days of events:
// this list keeps the older ones visible. Newer ones are added live from the engine's events.
import type { Rescue } from "./yields";

const r = (at: string, tx: string, pool: "A" | "B" | "C", by: string, fee: number, debtRepaid: number): Proof => ({
  at: new Date(at), tx, pool, by, fee: BigInt(fee), debtRepaid: BigInt(debtRepaid),
});
export type Proof = { at: Date; tx: string; pool: "A" | "B" | "C"; by: string; fee: bigint; debtRepaid: bigint };

const KEPT: Proof[] = [
  r("2026-12-13T17:55:07Z", "0292f5dd05e760273445b8c06078af92d8c818bc586f84a05dc9fa302f66005a", "A", "Rescue Vault", 115000, 879202511),
  r("2026-12-13T17:49:27Z", "d7452a10bc909e1c75a44f1a054afdf494dd114c0d30030a7817a3ddeb82bd70", "A", "Pledge", 55000, 559501036),
  r("2026-12-13T17:47:42Z", "b615139f8b2bad34621ba6db9d5f5faa6b5413c645d48572752b96ff0d02440b", "C", "xBTC holder", 120000, 14124),
  r("2026-12-13T17:45:17Z", "00872e3afd7882807d28ccd57dc4a42a838586f1abca64e7b04e561b7a992247", "B", "Rescue Vault", 115000, 1852887173),
];

/** Kept + live rescues, newest first, each transaction once. */
export function proofs(live: Rescue[] | undefined, poolOf: (shield: string) => Proof["pool"] | undefined, whoIs: (rescuer: string) => string): Proof[] {
  const all = new Map(KEPT.map((p) => [p.tx, p]));
  for (const x of live ?? []) {
    const pool = poolOf(x.shield);
    if (!all.has(x.tx) && pool) all.set(x.tx, { at: x.at, tx: x.tx, pool, by: whoIs(x.rescuer), fee: x.fee, debtRepaid: x.debtRepaid });
  }
  return [...all.values()].sort((a, b) => b.at.getTime() - a.at.getTime());
}
