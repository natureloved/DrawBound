import { NextResponse } from "next/server";
import { connectVault, countPositions, getPosition, listPositions, positionIdForVault, savePosition, withPositionLock, PositionCapacityError } from "@/lib/store";
import { assertWritePolicy } from "@/lib/security/policy";
import { getTachiAdapter, isLiveMode } from "@/lib/tachi";
import { readTachiSnapshot } from "@/lib/tachi/read-only";
import { resolveSession, guardRateLimit, withStorageErrorHandling, readJsonBody, badRequest, forbidden, unauthorized, hasAdminToken, parsePageParams, storageUnavailable, requireAdmin } from "@/app/api/_lib/http";
import { canonicalVaultRef } from "@/lib/wallet/address";
import { isDemoVault } from "@/lib/demo";
import { calculateCreditLimit } from "@/lib/domain/covenant";
import { restoreKeyHashFor } from "@/lib/auth/possession";
import { env } from "@/lib/config/env";
import type { CreditPosition } from "@/lib/domain/types";
import { observeAndPresent } from "@/lib/credit-observe";
import { protocolNow } from "@/lib/domain/clock";
import { presentCredit } from "@/lib/domain/credit";

export const dynamic = "force-dynamic";

/**
 * GET /api/positions
 *   - With a session token: returns that session's position as `position`.
 *   - With ?vault= or ?id=: returns that position, only when the caller's
 *     session owns it (otherwise 403), so position data is not enumerable.
 *   - The full `positions` list requires admin authorization.
 *
 * A position carries collateral, debt, proof digests and transition refs, so an
 * anonymous listing would expose every caller's credit standing.
 */
async function getHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;

  const url = new URL(request.url);
  const vaultParam = url.searchParams.get("vault");
  const vault = vaultParam ? canonicalVaultRef(vaultParam) : null;
  const id = url.searchParams.get("id");
  const session = resolveSession(request);
  const admin = hasAdminToken(request);

  let position: CreditPosition | null = null;
  let rehydrationFailed = false;

  if (id || vault) {
    // A position addressed explicitly is only readable by its owner or an admin.
    if (!session && !admin) {
      return unauthorized("A session token or admin token is required to read a specific position");
    }
    if (id) position = await getPosition(id);
    if (!position && vault) position = await getPosition(positionIdForVault(vault));
    if (position && session && position.id !== session.positionId && !admin) {
      return forbidden("Session does not own this position");
    }
  } else if (session) {
    position = await getPosition(session.positionId);
    if (!position && session.vaultRef) {
      // Serverless container cold-start fallback: re-hydrate the position for this
      // authenticated session. The collateral must come from the same source the
      // rest of the protocol uses: in live mode that is a real chain read, and a
      // read that fails yields NO position rather than one invented at 5,000 sats
      // (which would hand the session a 500-unit credit limit for collateral that
      // was never observed).
      let collateral = 5000;
      if (isLiveMode()) {
        try {
          const snapshot = await readTachiSnapshot({ vaultAddress: session.vaultRef });
          if (!snapshot.vault?.readComplete) collateral = 0;
          else collateral = snapshot.vault.lockedSats;
        } catch {
          collateral = 0;
          rehydrationFailed = true;
        }
      }
      // A failed live read must not mint a fresh zero-collateral position either:
      // there is nothing to restore, so report the degradation instead.
      if (!rehydrationFailed) {
        // Rehydrate into the session own position id. Omitting it used to
        // fall back to the shared vault-derived id, collapsing every demo
        // visitor into one shared position after a cold start.
        const demo = session.positionId.startsWith("pos_demo_") || (isDemoVault(session.vaultRef) && !isLiveMode());
        position = await connectVault(session.vaultRef, collateral, undefined, {
          positionId: session.positionId,
          demo,
          sessionPublicKey: session.publicKey,
          ownershipAddress: session.ownershipAddress,
          restoreKeyHash:
            demo || (isLiveMode() && !session.ownershipVerified) ? undefined : restoreKeyHashFor(session.publicKey),
          collateralBasis: isLiveMode() ? "live-chain-read" : "modeled",
        });
      }
    }
  }

  // The full list is admin-only and paginated; an ordinary caller gets only
  // their own position.
  const page = parsePageParams(url);
  const positions = admin ? await listPositions(page) : [];
  const totalPositions = admin ? await countPositions() : undefined;

  const presented = position ? await observeAndPresent(position, protocolNow()) : null;
  const presentedList = admin
    ? positions.map((entry) => presentCredit(entry, protocolNow()).position)
    : [];

  return NextResponse.json(
    {
      position: presented?.position ?? null,
      credit: presented?.credit ?? null,
      positions: presentedList,
      ...(admin ? { pagination: { ...page, total: totalPositions, returned: positions.length } } : {}),
      adapterMode: isLiveMode() ? "live" : "fixture",
      ownershipVerified: session?.ownershipVerified ?? null,
      ...(rehydrationFailed
        ? { notice: "position could not be re-hydrated: the Tachi daemon did not answer the collateral read" }
        : {}),
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * POST /api/positions, open a new (testnet-capped) position via the adapter.
 * Operator seed path only (admin token; ALLOW_INSECURE_RESET local-demo
 * opt-in aside): a session holder minting fixture positions at will could
 * fill the store to capacity. Production onboarding is /api/wallet/connect.
 * The store additionally enforces MAX_POSITIONS on every new position.
 */
async function postHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;

  const adminError = requireAdmin(request);
  if (adminError) return adminError;

  const body = await readJsonBody(request);
  const collateralSats = Number(body.collateralSats);
  try {
    assertWritePolicy(env.network(), collateralSats);
  } catch (error) {
    return forbidden(error instanceof Error ? error.message : "Write policy rejected");
  }

  // Owner is folded into the fixture vault ref; bound it so a caller cannot
  // mint unbounded-length identifiers (or smuggle separators/control chars).
  if (body.owner !== undefined && typeof body.owner !== "string") {
    return badRequest("owner must be a string");
  }
  const owner = typeof body.owner === "string" && body.owner.trim() ? body.owner.trim() : "demo";
  if (owner.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(owner)) {
    return badRequest("owner must be 1-64 chars of letters, digits, dot, underscore or hyphen");
  }
  const created = await getTachiAdapter().createVault({ owner, collateralSats });
  const vaultRef = canonicalVaultRef(created.vaultRef);
  const id = positionIdForVault(vaultRef);

  const position: CreditPosition = {
    id,
    vaultRef,
    collateralSats,
    debtUnits: 0,
    principalUnits: 0,
    accruedInterestUnits: 0,
    totalDebtUnits: 0,
    issuedCreditUnits: 0,
    creditUnit: "dbSTRC",
    creditLimitUnits: calculateCreditLimit(collateralSats),
    minHealthBps: env.minHealthBps(),
    state: "COLLATERALIZED",
    exitStatus: "LOCKED",
    drawCount: 0,
    nonce: 0,
  };
  // Create under the position lock with the existence check inside it, so
  // two concurrent seeds cannot both pass and overwrite each other.
  return withPositionLock(id, async () => {
    if (await getPosition(id)) return badRequest("A position already exists for this vault");
    try {
      await savePosition(position);
    } catch (error) {
      if (error instanceof PositionCapacityError) {
        return NextResponse.json({ error: "Position capacity reached", detail: error.message }, { status: 503 });
      }
      return storageUnavailable(error);
    }
    return NextResponse.json({ position, adapterMode: isLiveMode() ? "live" : "fixture" });
  });
}

export const GET = withStorageErrorHandling(getHandler);

export const POST = withStorageErrorHandling(postHandler);
