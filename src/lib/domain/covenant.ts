import type { CreditPosition, LoanHealthProof } from "./types";
import { canTransition } from "./state-machine";
import { env } from "../config/env";

export interface CovenantInput {
  position: CreditPosition;
  proof?: LoanHealthProof;
  requestedAmount: number;
  /**
   * Nonce presented with the transition request. When supplied it MUST equal the
   * position's current nonce: a replayed or out-of-order request fails closed.
   */
  expectedNonce?: number;
  now?: Date;
  expectedNetwork?: string;
  expectedCovenantVersion?: string;
}

export interface CovenantDecision {
  allowed: boolean;
  reason: string;
  resultingState: CreditPosition["state"];
}

/**
 * Default collateral sats backing one credit unit in the prototype risk model
 * (5000 sats collateral <-> 500 unit credit limit, i.e. 1 unit = 10 sats).
 * Overridable per deployment via CREDIT_UNIT_SATS.
 */
export const DEFAULT_COLLATERAL_SATS_PER_UNIT = 10;

/**
 * Ceiling for a reported health ratio (65000 bps = 650%). Derived proofs,
 * the reference oracle, and the oracle client all cap health here, so a
 * proof AT this value is a lower bound ("at least 650%"), not an exact
 * ratio. Single source of truth: derive.ts and oracle-client.ts import it.
 */
export const MAX_HEALTH_BPS = 65000;

/** Live sats-per-credit-unit ratio shared by the credit-limit calculator and the health verifier. */
export function collateralSatsPerUnit(): number {
  return env.creditUnitSats();
}

/** @deprecated Use collateralSatsPerUnit(); kept as the default value. */
export const COLLATERAL_SATS_PER_UNIT = DEFAULT_COLLATERAL_SATS_PER_UNIT;

/**
 * Calculates the dynamic credit limit from collateral sats at the configured
 * sats-per-unit ratio.
 */
export function calculateCreditLimit(collateralSats: number): number {
  if (!collateralSats || collateralSats <= 0) return 0;
  return Math.max(1, Math.floor(collateralSats / collateralSatsPerUnit()));
}

/**
 * Largest total debt (units) whose obligation still satisfies the health
 * floor: collateralSats / (debtUnits * satsPerUnit) >= minHealthBps / 10000.
 * At the defaults (5000 sats, 10 sats/unit, 12500 bps) this is 400 units,
 * NOT the 500-unit nominal credit limit: drawing to the credit limit is
 * 100% LTV, which is below the 125% floor. BigInt keeps the comparison
 * exact at any collateral size. Returns 0 when the floor or the collateral
 * is not a usable positive integer (fail closed).
 */
export function maxDebtUnitsForHealth(
  position: Pick<CreditPosition, "collateralSats" | "minHealthBps">,
): number {
  const { collateralSats, minHealthBps } = position;
  if (!Number.isInteger(collateralSats) || collateralSats <= 0) return 0;
  if (!Number.isInteger(minHealthBps) || minHealthBps <= 0) return 0;
  const cap =
    (BigInt(collateralSats) * 10000n) /
    (BigInt(minHealthBps) * BigInt(collateralSatsPerUnit()));
  return cap > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(cap);
}

/**
 * Maximum additional units drawable right now: the tighter of the nominal
 * credit limit and the post-draw health cap, minus debt already drawn.
 * This is the number a UI should present as the draw ceiling; the raw
 * credit limit overstates it whenever minHealthBps > 10000.
 */
export function obligationUnits(
  position: Pick<CreditPosition, "debtUnits"> & { totalDebtUnits?: number },
): number {
  return Number.isInteger(position.totalDebtUnits) ? position.totalDebtUnits! : position.debtUnits;
}

export function maxDrawUnits(
  position: Pick<CreditPosition, "collateralSats" | "creditLimitUnits" | "debtUnits" | "minHealthBps"> & {
    totalDebtUnits?: number;
    state?: CreditPosition["state"];
  },
): number {
  if (position.state === "DEFAULTED" || position.state === "LIQUIDATING" || position.state === "EXITED") return 0;
  const effectiveCreditLimit = position.creditLimitUnits || calculateCreditLimit(position.collateralSats);
  const ceiling = Math.min(effectiveCreditLimit, maxDebtUnitsForHealth(position));
  return Math.max(0, ceiling - obligationUnits(position));
}

/** Projected health (bps) if `requestedAmount` were drawn on top of current debt. */
export function postDrawHealthBps(
  position: Pick<CreditPosition, "collateralSats" | "debtUnits"> & { totalDebtUnits?: number },
  requestedAmount: number,
): number {
  const postDebtUnits = obligationUnits(position) + requestedAmount;
  if (postDebtUnits <= 0) return Number.POSITIVE_INFINITY;
  const obligationSats = postDebtUnits * collateralSatsPerUnit();
  if (obligationSats <= 0 || position.collateralSats <= 0) return 0;
  return Math.floor((position.collateralSats / obligationSats) * 10000);
}

export function evaluateDraw({
  position,
  proof,
  requestedAmount,
  expectedNonce,
  now = new Date(),
  expectedNetwork = env.network(),
  expectedCovenantVersion = "drawbound-v1",
}: CovenantInput): CovenantDecision {
  // EXITED is absorbing: a denial must never move an exited position back to
  // FROZEN (which permits repay/unlock and, via later transitions, reopening).
  const deny = (reason: string): CovenantDecision => ({
    allowed: false,
    reason,
    resultingState: position.state === "EXITED" ? "EXITED" : "FROZEN",
  });
  // A state-machine refusal preserves the current state instead of freezing:
  // FROZEN stays FROZEN (repay/unlock remain reachable), UNLOCKABLE stays
  // UNLOCKABLE, EMPTY stays EMPTY. Freezing here would let a rejected draw
  // attempt move a position backwards through the lifecycle.
  const denyPreservingState = (reason: string): CovenantDecision => ({
    allowed: false,
    reason,
    resultingState: position.state,
  });

  if (position.state === "EXITED") return deny("Position has exited");
  // State machine is enforced at the gate, not just documented: FROZEN,
  // EMPTY and UNLOCKABLE positions cannot open new credit.
  if (!canTransition(position.state, "DRAW")) {
    return denyPreservingState(`Position state ${position.state} does not permit DRAW`);
  }
  if (requestedAmount <= 0 || !Number.isInteger(requestedAmount)) return deny("Amount must be a positive whole unit");

  // Replay / out-of-order guard: the presented nonce must match the position state.
  if (expectedNonce !== undefined) {
    if (!Number.isInteger(expectedNonce) || expectedNonce < 0) return deny("Transition nonce must be a non-negative integer");
    if (expectedNonce !== position.nonce) return deny("Transition nonce does not match position state (stale or replayed request)");
  }

  const maxDraws = env.maxDrawsPerPosition();
  if (maxDraws && position.drawCount >= maxDraws) {
    return deny("Draw cap reached for this position");
  }

  const effectiveCreditLimit = position.creditLimitUnits || calculateCreditLimit(position.collateralSats);
  const outstanding = obligationUnits(position);
  if (outstanding + requestedAmount > effectiveCreditLimit) {
    return deny("Requested amount exceeds credit limit");
  }

  if (!proof) return deny("No loan-health proof supplied");
  if (proof.verification !== "VERIFIED") return deny("Proof is not verified");
  if (proof.positionId !== position.id) return deny("Proof is bound to another position");
  if (proof.collateralRef !== position.vaultRef) return deny("Proof is bound to another TAURUS vault");
  if (proof.network !== expectedNetwork) return deny("Proof network is not allowlisted");
  if (proof.covenantVersion !== expectedCovenantVersion) return deny("Covenant version mismatch");
  if (new Date(proof.expiresAt).getTime() <= now.getTime()) return deny("Proof is stale");
  if (proof.healthBps < position.minHealthBps) return deny("Loan health is below covenant threshold");

  // Post-draw health: the proof attests health at CURRENT debt, so checking
  // it alone lets a draw take the position to 100% LTV (the full credit
  // limit) under a 125% floor. The covenant must evaluate the debt this
  // draw would create against collateral and the floor, and cap the draw
  // at maxDrawUnits.
  if (!Number.isInteger(position.minHealthBps) || position.minHealthBps <= 0) {
    return deny("Covenant health floor is not configured");
  }
  if (requestedAmount > maxDrawUnits(position)) {
    // Asking for more than capacity is not an unhealthy position: the
    // current debt already cleared the floor above. Preserve state so a
    // too-large request cannot freeze (and thereby brick) a healthy loan.
    return denyPreservingState(
      `Requested amount exceeds maximum draw of ${maxDrawUnits(position)} units at the ` +
        `${position.minHealthBps} bps health floor (post-draw health would be ` +
        `${postDrawHealthBps(position, requestedAmount)} bps)`,
    );
  }
  // The proof may value collateral differently from the recorded sats
  // (external oracle). When debt is already outstanding its health ratio
  // scales deterministically with debt, so require the proof-implied
  // post-draw health to clear the floor too. Two cases carry no exact
  // ratio to scale, and the position-based cap above is the binding check
  // there instead:
  //  - zero debt (health is reported at the cap by construction), and
  //  - a capped proof (healthBps == MAX_HEALTH_BPS): the true ratio is
  //    >= 650% and unknown above that, so scaling the cap understates
  //    post-draw health and would deny draws far inside real capacity
  //    (e.g. 10 units outstanding against 50000 sats: true health is
  //    5000000 bps, but scaling the 65000 cap blocks any draw over ~42
  //    units despite a 3990-unit position-based capacity).
  if (outstanding > 0 && proof.healthBps < MAX_HEALTH_BPS) {
    // Integer comparison with +1 bp tolerance: attested health is floored,
    // so a draw landing exactly on the floor (16666 bps at 300 units debt,
    // 12500 after drawing 100) must not fail on rounding alone.
    const scaledNumerator = BigInt(Math.floor(proof.healthBps) + 1) * BigInt(outstanding);
    const floorNumerator =
      BigInt(position.minHealthBps) * BigInt(outstanding + requestedAmount);
    if (scaledNumerator <= floorNumerator) {
      // Current health cleared the floor; only the requested size breaches
      // it under the oracle valuation. Preserve state (see max-draw denial).
      return denyPreservingState("Post-draw loan health is below covenant threshold");
    }
  }

  return { allowed: true, reason: "Fresh verified proof satisfies covenant", resultingState: "ACTIVE" };
}
