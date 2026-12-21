import type { CreditPosition } from "./types";

/**
 * Structural invariants of a position about to be committed. Routes assert
 * these on the NEXT position BEFORE any broadcast: asserting after the
 * daemon has committed means the chain moved, the ledger did not, and the
 * thrown error leaves no receipt or journal entry to reconcile from.
 *
 * Deliberately NOT asserted here: post-draw health (the covenant gate owns
 * it, and an underwater FROZEN position must still be repayable).
 */
export function assertPositionInvariants(position: CreditPosition): void {
  for (const [field, value] of [
    ["debtUnits", position.debtUnits],
    ["creditLimitUnits", position.creditLimitUnits],
    ["collateralSats", position.collateralSats],
    ["drawCount", position.drawCount],
    ["nonce", position.nonce],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`Position ${field} must be a non-negative integer, got ${value}`);
    }
  }
  const principal = position.principalUnits ?? position.debtUnits;
  const interest = position.accruedInterestUnits ?? 0;
  if (!Number.isInteger(principal) || principal < 0) {
    throw new Error(`Position principalUnits must be a non-negative integer, got ${principal}`);
  }
  if (!Number.isInteger(interest) || interest < 0) {
    throw new Error(`Position accruedInterestUnits must be a non-negative integer, got ${interest}`);
  }
  if (position.totalDebtUnits != null && position.totalDebtUnits !== principal + interest) {
    throw new Error("totalDebtUnits must equal principalUnits + accruedInterestUnits");
  }
  if (position.debtUnits !== (position.totalDebtUnits ?? principal + interest) && position.principalUnits != null) {
    throw new Error("debtUnits must equal the total obligation (principal + accrued interest)");
  }
  // Credit limit bounds issued principal. Accrued interest may push the total
  // obligation above the nominal limit; that is a health/default event, not
  // an invariant break, and the position must remain repayable.
  if (principal > position.creditLimitUnits) throw new Error("Principal exceeds credit limit");
  if (position.exitStatus === "AVAILABLE" && position.debtUnits !== 0) {
    throw new Error("Collateral cannot be available while debt is nonzero");
  }
  if (position.state === "EXITED" && position.debtUnits !== 0) {
    throw new Error("Exited position cannot carry debt");
  }
}
