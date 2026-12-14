export type Decision = { do: "nothing" | "open" | "cancel" | "pledge" | "vault" | "wait"; why: string; escrow?: string; outside?: boolean };
export declare const escrowCost: (pledge: { amount: bigint }) => bigint;
export declare const gain: (quote: { debt_repaid: bigint; fee: bigint }) => bigint;
export declare function decide(
  loan: { hf?: bigint; auction: boolean; quote?: { debt_repaid: bigint; fee: bigint }; debtIsUsdc: boolean },
  rules: { trigger: bigint; vaultMin: bigint; vaultShare: bigint; vaultCash: bigint; pledges: { escrow: string; minFee: bigint; amount: bigint; capacity: bigint }[] },
): Decision;
