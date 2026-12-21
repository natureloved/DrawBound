import { NextResponse } from "next/server";
import { deriveHealthProof } from "@/lib/proofs/derive";
import { normalizeProof } from "@/lib/proofs/normalize";
import { verifyNormalizedProof } from "@/lib/proofs/verify";
import { fetchLiveLoanHealthProof } from "@/lib/proofs/oracle-client";
import { getPosition, setProof } from "@/lib/store";
import { isLiveMode } from "@/lib/tachi";
import { badRequest, resolveSession, guardRateLimit, withStorageErrorHandling, readJsonBody, unauthorized } from "@/app/api/_lib/http";
import { env } from "@/lib/config/env";
import { withLiveAccrual } from "@/lib/domain/credit";
import { protocolNow } from "@/lib/domain/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/proofs — refresh the loan-health attestation for the SESSION's position.
 *
 * A session is required: proofs mutate position state, and the position is
 * resolved from the authenticated session (never from client-supplied ids).
 *
 * Modes:
 *   - live mode (or body.live): real chain read / configured HAT oracle.
 *   - fixture mode: a debt-aware proof derived from the session position's
 *     own collateral/debt. Caller-selected fixture kinds (healthy/unhealthy/
 *     stale/invalid) were removed: they let a caller stamp an arbitrary
 *     health onto a position, which the next draw then ignored anyway.
 *   - body.proof: an externally supplied envelope, accepted only in strict
 *     mode (PROOF_RELAY_PUBLIC_KEYS set), bound to this position/vault, and
 *     carrying a valid allowlisted Schnorr signature (else 400/422). An
 *     unsigned caller-supplied proof is never stored.
 */
/**
 * GET is not a read: refreshing a proof mutates position state, so the route
 * is POST-only. Answer explicitly instead of Next's bare 405, so a demo
 * caller gets a usable message rather than a confusing status.
 */
export async function GET() {
  return NextResponse.json(
    { error: "Method not allowed", detail: "Use POST /api/proofs with a session token" },
    { status: 405 },
  );
}

async function postHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;

  const body = await readJsonBody(request);
  const session = resolveSession(request, body);
  if (!session) return unauthorized("Missing or expired session; connect a wallet first");
  const stored = await getPosition(session.positionId);
  if (!stored) return unauthorized("Session references an unknown position; reconnect");
  const current = withLiveAccrual(stored, protocolNow());

  if (body.kind !== undefined) {
    return badRequest("Fixture proof kinds were removed; POST without kind to refresh the debt-aware proof for your position");
  }

  let proof;
  if (body.proof) {
    if (env.proofRelayPublicKeys().length === 0) {
      return badRequest("Externally supplied proofs are only accepted in strict mode (PROOF_RELAY_PUBLIC_KEYS set) with an allowlisted oracle signature");
    }
    proof = normalizeProof(body.proof);
    if (proof.positionId !== current.id || proof.collateralRef !== current.vaultRef) {
      return badRequest("Supplied proof is not bound to this session position and vault");
    }
  } else if (isLiveMode() || body.live === true) {
    try {
      proof = await fetchLiveLoanHealthProof({
        vaultRef: current.vaultRef,
        positionId: current.id,
        network: env.network(),
        debtUnits: current.totalDebtUnits ?? current.debtUnits,
        collateralSats: current.collateralSats,
      });
    } catch (error) {
      // A configured oracle (or live chain read) that cannot attest is a
      // denial with a reason, never a downgrade to a self-derived proof and
      // never an unhandled 500.
      return NextResponse.json(
        {
          error: "Loan-health attestation unavailable",
          detail: error instanceof Error ? error.message : "health proof could not be derived",
        },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
  } else {
    proof = deriveHealthProof(current);
  }

  if (!verifyNormalizedProof(proof)) {
    return NextResponse.json({ error: "Proof verification failed", proof }, { status: 422 });
  }

  await setProof(current.id, proof);
  return NextResponse.json({
    proof,
    // Never claim an oracle that is not configured: `source` is the proof's own
    // label, `basis` says what this server actually had available.
    source: proof.source ?? "unsigned",
    basis: env.hatOracleUrl() ? "oracle-attestation" : current.collateralBasis === "modeled" || !isLiveMode() ? "modeled-collateral" : "live-chain-read",
    mode: isLiveMode() ? "LIVE" : "FIXTURE",
  });
}

export const POST = withStorageErrorHandling(postHandler);
