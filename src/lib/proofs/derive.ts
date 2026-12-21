import type { CreditPosition, LoanHealthProof } from "../domain/types";
import { normalizeProof } from "./normalize";
import { collateralSatsPerUnit, MAX_HEALTH_BPS } from "../domain/covenant";
import { env } from "../config/env";

/** Ceiling for the reported health factor; see covenant.ts (a capped value is a lower bound). */
export { MAX_HEALTH_BPS };

/**
 * Derives a HAT/RIP-shaped loan-health attestation from the position's own known
 * state. This is a SERVER-DERIVED attestation (source: "derived"), not an
 * independently signed oracle statement:
 * - `collateralSats` is the collateral captured from a live vault read at
 *   connect/refresh (or the modeled fallback when no on-chain balance exists);
 * - `debtUnits` is the position's current drawn debt.
 *
 * The health ratio is collateral sats over debt obligation sats in basis points
 * (10000 bps = 100%); at the credit limit the obligation equals 100% of
 * collateral. Deployments that must not trust the server's own computation
 * should configure PROOF_RELAY_PUBLIC_KEYS (strict mode) or HAT_ORACLE_URL,
 * which replaces derived attestations with independently signed ones.
 */
export function deriveHealthProof(
  position: Pick<CreditPosition, "id" | "vaultRef" | "collateralSats" | "debtUnits"> & { totalDebtUnits?: number },
  opts: {
    network?: string;
    now?: Date;
    verification?: LoanHealthProof["verification"];
    source?: LoanHealthProof["source"];
    debtBasis?: LoanHealthProof["debtBasis"];
  } = {},
): LoanHealthProof {
  const network = opts.network ?? env.network();
  const now = opts.now ?? new Date();
  // The 5,000-sat rehearsal floor exists so the fixture demo has something to
  // show. It must never apply to a live position: "no collateral read" becoming
  // "5,000 sats of collateral" is how a vault nobody funded turns into
  // borrowable capacity. There, zero collateral derives zero health, and a zero
  // collateral vault has no credit limit either, so the draw gate denies.
  const collateralSats = position.collateralSats > 0 ? position.collateralSats : env.liveEnabled() ? 0 : 5000;
  const obligationUnits = Number.isInteger(position.totalDebtUnits) ? position.totalDebtUnits! : position.debtUnits;
  const obligationSats = obligationUnits * collateralSatsPerUnit();
  const healthBps =
    collateralSats <= 0
      ? 0
      : obligationSats > 0
        ? Math.min(MAX_HEALTH_BPS, Math.floor((collateralSats / obligationSats) * 10000))
        : MAX_HEALTH_BPS;
  const maxAgeMs = env.proofMaxAgeSeconds() * 1000;
  return normalizeProof({
    positionId: position.id,
    network,
    collateralRef: position.vaultRef,
    covenantVersion: "drawbound-v1",
    healthBps,
    debtUnits: obligationUnits,
    debtBasis: opts.debtBasis ?? "position-record",
    observedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + Math.min(maxAgeMs, 300_000) - 60_000).toISOString(),
    verification: opts.verification ?? "VERIFIED",
    source: opts.source ?? "derived",
  });
}
