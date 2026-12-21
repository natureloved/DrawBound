import { NextResponse } from "next/server";
import { issueOwnershipChallenge } from "@/lib/auth/ownership";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { badRequest, guardRateLimit, readJsonBody, withStorageErrorHandling } from "@/app/api/_lib/http";
import { canonicalVaultRef, isMixedCaseBech32 } from "@/lib/wallet/address";
import { isHex } from "@/lib/wallet/canonical";

export const dynamic = "force-dynamic";

/**
 * POST /api/wallet/challenge, request single-use connect challenges.
 *
 * Body: { vaultRef: string, sessionPublicKey?: string }
 * Returns the BIP-322 ownership challenge { challenge, nonce, expiresAt }
 * and, when sessionPublicKey is presented, a session-key possession
 * challenge { possession: { challenge, nonce, expiresAt } } that connect
 * requires: sign possession.challenge with the session private key and
 * present possessionNonce plus possessionSignature to /api/wallet/connect.
 * The vault ref is canonicalized before either challenge is bound to it, so
 * an uppercase bech32 spelling cannot split the binding.
 */
async function postHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;

  const body = await readJsonBody(request);
  const vaultRefRaw = typeof body.vaultRef === "string" ? body.vaultRef.trim() : "";
  if (vaultRefRaw.length <= 4 || vaultRefRaw.length > 200 || /[\u0000-\u0020\u007f]/.test(vaultRefRaw)) {
    return badRequest("Invalid vault reference");
  }
  if (isMixedCaseBech32(vaultRefRaw)) {
    return badRequest("Vault reference is mixed-case bech32, which is invalid; use the all-lowercase (or all-uppercase) address");
  }
  const vaultRef = canonicalVaultRef(vaultRefRaw);

  const issued = issueOwnershipChallenge(vaultRef);
  const sessionPublicKey = typeof body.sessionPublicKey === "string" ? body.sessionPublicKey.trim().toLowerCase() : "";
  if (sessionPublicKey && !isHex(sessionPublicKey, 32)) {
    return badRequest("sessionPublicKey must be a 32-byte x-only Schnorr public key (64 hex chars)");
  }
  const possession = sessionPublicKey ? issuePossessionChallenge(vaultRef, sessionPublicKey) : undefined;
  return NextResponse.json(
    { ...issued, vaultRef, ...(possession ? { possession } : {}) },
    { headers: { "cache-control": "no-store" } },
  );
}

export const POST = withStorageErrorHandling(postHandler);
