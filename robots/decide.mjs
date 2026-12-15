// What the guardian does with one loan. Pure function: no network, easy to test.
const S7 = 10_000_000n;

/** The escrow pays a 0.3 % fee on its WHOLE amount, even when the rescue uses a small part of it (to our admin on testnet). */
export const escrowCost = (pledge) => (pledge.amount * 30n) / 10_000n;
/** What the rescuer earns on this rescue, in USDC (7 decimals). */
export const gain = (quote) => (quote.debt_repaid * quote.fee) / S7;

/**
 * @param loan   { hf, auction: boolean, quote?, debtIsUsdc }
 * @param rules  { trigger, vaultMin, vaultShare, vaultCash, pledges: [{ escrow, minFee, amount, capacity }] }
 * @returns { do: "nothing" | "open" | "cancel" | "pledge" | "vault" | "wait", why, escrow? }
 */
export function decide(loan, rules) {
  if (loan.hf === undefined) return { do: "nothing", why: "no fresh price" };
  const atRisk = loan.hf < rules.trigger;
  if (!loan.auction) return atRisk ? { do: "open", why: "health under the trigger" } : { do: "nothing", why: "safe" };
  if (!atRisk) return { do: "cancel", why: "the loan recovered on its own" };
  const q = loan.quote;
  if (!q) return { do: "wait", why: "no quote" };
  if (!loan.debtIsUsdc) return { do: "wait", why: "needs an outside rescuer (the locked money is USDC)", outside: true };

  // Smallest pledge that covers the rescue, at its backer's price, and that does not lose money on fees.
  const fits = rules.pledges.filter((p) => p.capacity >= q.debt_repaid).sort((a, b) => (a.amount < b.amount ? -1 : 1));
  const ready = fits.find((p) => q.fee >= p.minFee && gain(q) > escrowCost(p));
  if (ready) return { do: "pledge", escrow: ready.escrow, why: "a pledge covers it" };
  const vaultFits = q.debt_repaid <= (rules.vaultCash * rules.vaultShare) / S7;
  if (vaultFits && q.fee >= rules.vaultMin) return { do: "vault", why: "no cheaper rescuer came" };
  if (!fits.length && !vaultFits) return { do: "wait", why: "larger than the locked money: needs an outside rescuer", outside: true };
  return { do: "wait", why: "the reward is still rising" };
}
