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
  if (position.debtUnits > position.creditLimitUnits) throw new Error("Debt exceeds credit limit");
  if (position.exitStatus === "AVAILABLE" && position.debtUnits !== 0) {
    throw new Error("Collateral cannot be available while debt is nonzero");
  }
  if (position.state === "EXITED" && position.debtUnits !== 0) {
    throw new Error("Exited position cannot carry debt");
  }
}
