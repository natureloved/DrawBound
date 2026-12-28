import { NextResponse } from "next/server";
import { readTachiSnapshot } from "@/lib/tachi/read-only";
import { connectVault, getPosition, positionIdForVault, withPositionLock, PositionCapacityError } from "@/lib/store";
import { fetchLiveLoanHealthProof } from "@/lib/proofs/oracle-client";
import { verifyNormalizedProof } from "@/lib/proofs/verify";
import { checkVaultRef, isLiveMode } from "@/lib/tachi";
import { createSession, revokeSessionsForPosition } from "@/lib/auth/sessions";
import {
  consumeOwnershipChallenge,
  isP2trAddress,
  normalizeOwnershipPublicKey,
  ownershipAddressMatchesPublicKey,
  ownershipBoundToVault,
  verifyOwnershipSignature,
  type OwnershipPublicKey,
} from "@/lib/auth/ownership";
import { matchesRestoreKeyHash, restoreKeyHashFor, verifyPossessionProof } from "@/lib/auth/possession";
import { TachiHttpClient } from "@/lib/tachi/http-client";
import { badRequest, forbidden, guardRateLimit, withStorageErrorHandling, hasAdminToken, readJsonBody, storageUnavailable } from "@/app/api/_lib/http";
import { isHex } from "@/lib/wallet/canonical";
import { canonicalVaultRef, isMixedCaseBech32 } from "@/lib/wallet/address";
import { demoPositionId, isDemoVault } from "@/lib/demo";
import { isPublicLiveShowcaseVault } from "@/lib/public-live-vault";
import { env } from "@/lib/config/env";
import { observeAndPresent } from "@/lib/credit-observe";
import { protocolNow } from "@/lib/domain/clock";

export const dynamic = "force-dynamic";

// Re-exported for existing callers; the canonical implementations live in
// lib/demo so every route shares the same demo scoping.
export { demoPositionId, isDemoVault };
export { KNOWN_DEMO_VAULTS } from "@/lib/demo";

/**
 * Connect a self-custodial vault and open an authenticated session.
 *
 * Body: { vaultRef, sessionPublicKey, possessionNonce, possessionSignature }
 *
 * The browser generates an ephemeral Schnorr keypair, keeps the private key,
 * and proves possession of it by signing the single-use challenge from
 * POST /api/wallet/challenge (bound to the canonical vault ref and the
 * public key). Registering a public key without that proof used to hand a
 * session token for another visitor demo position to anyone who knew the
 * public key, which is not a secret. Every later draw/repay/unlock must carry
 * the returned session token plus a signature by that key. Connecting an
 * already-known vault RESTORES its position (debt, receipts) instead of
 * resetting it.
 *
 * Honesty note: connecting proves control of the browser key, not ownership of
 * the vault. Vault ownership is enforced at the chain level in live mode, where
 * the credit transition must be a Taurus-signed transaction for that vault.
 */
async function postHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;

  const body = await readJsonBody(request);
  const vaultRefRaw = typeof body.vaultRef === "string" ? body.vaultRef.trim() : "";
  const vaultRef = canonicalVaultRef(vaultRefRaw);
  if (vaultRefRaw.length <= 4 || vaultRefRaw.length > 200 || /[\u0000-\u0020\u007f]/.test(vaultRefRaw)) {
    return badRequest("Invalid vault reference");
  }
  // Mixed-case bech32 is invalid (BIP-173): it used to escape demo scoping
  // and mint a separate modeled position instead of being refused.
  if (isMixedCaseBech32(vaultRefRaw)) {
    return badRequest("Vault reference is mixed-case bech32, which is invalid; use the all-lowercase (or all-uppercase) address");
  }
  const sessionPublicKey = typeof body.sessionPublicKey === "string" ? body.sessionPublicKey.trim().toLowerCase() : "";
  if (!isHex(sessionPublicKey, 32)) {
    return badRequest("sessionPublicKey must be a 32-byte x-only Schnorr public key (64 hex chars)");
  }

  // Session-key possession proof, required before anything else is trusted
  // or consumed: the caller must sign the single-use connect challenge with
  // the private key matching sessionPublicKey.
  const possessionNonce = typeof body.possessionNonce === "string" ? body.possessionNonce.trim() : "";
  const possessionSignature = typeof body.possessionSignature === "string" ? body.possessionSignature.trim() : "";
  if (!possessionNonce || !possessionSignature) {
    return badRequest(
      "Connect requires a session-key possession proof: request a challenge from POST /api/wallet/challenge " +
        "with { vaultRef, sessionPublicKey }, sign it with the session private key, and present possessionNonce and possessionSignature",
    );
  }
  if (!verifyPossessionProof({ vaultRef, sessionPublicKey, nonce: possessionNonce, signature: possessionSignature })) {
    return forbidden("Session-key possession proof is invalid, expired, or already used; request a new challenge");
  }

  // Optional BIP-322 ownership proof: single-use challenge signed by the vault
  // user key, verified against the operator's key-path P2TR ownership address.
  let ownershipVerified = false;
  let ownershipAddress: string | undefined;
  let ownershipPublicKey: OwnershipPublicKey | undefined;
  const ownershipNonce = typeof body.ownershipNonce === "string" ? body.ownershipNonce.trim() : "";
  const ownershipAddrRaw = typeof body.ownershipAddress === "string" ? body.ownershipAddress.trim() : "";
  const ownershipSig = typeof body.ownershipSignature === "string" ? body.ownershipSignature.trim() : "";
  const ownershipPubRaw = typeof body.ownershipPublicKey === "string" ? body.ownershipPublicKey.trim() : "";
  if (ownershipNonce || ownershipAddrRaw || ownershipSig || ownershipPubRaw) {
    if (!ownershipNonce || !ownershipAddrRaw || !ownershipSig) {
      return badRequest("Incomplete ownership proof: ownershipNonce, ownershipAddress and ownershipSignature are all required");
    }
    const challengeMessage = consumeOwnershipChallenge(ownershipNonce, vaultRef);
    if (!challengeMessage) {
      return badRequest("Ownership challenge is invalid, expired, or already used; request a new one");
    }
    if (!isP2trAddress(ownershipAddrRaw)) {
      return badRequest("ownershipAddress must be a bech32 P2TR address");
    }
    if (!verifyOwnershipSignature({ challengeMessage, ownershipAddress: ownershipAddrRaw, signatureBase64: ownershipSig })) {
      return badRequest("Ownership signature failed BIP-322 verification");
    }
    if (ownershipPubRaw) {
      // The daemon indexes vaults by user key hex, not by address, so the
      // key is presented explicitly, and must derive the very address the
      // signature proved control of, or it binds nothing.
      const parsed = normalizeOwnershipPublicKey(ownershipPubRaw);
      const addressNetwork = env.network() === "mainnet" ? "mainnet" : env.network() === "regtest" ? "regtest" : "testnet";
      if (!parsed || !ownershipAddressMatchesPublicKey(ownershipAddrRaw, parsed, addressNetwork)) {
        return badRequest("ownershipPublicKey must be the compressed or x-only public key deriving ownershipAddress");
      }
      ownershipPublicKey = parsed;
    }
    ownershipVerified = true;
    ownershipAddress = canonicalVaultRef(ownershipAddrRaw);
  }

  // NOTE: the REQUIRE_OWNERSHIP_PROOF strict check deliberately does NOT run
  // here. A valid signature proves control of some key, not of this vault;
  // strict mode requires the signature to be BOUND to the vault, and binding
  // needs the existing position record and the daemon lookup below. Checking
  // signature-only here let any unrelated key satisfy strict mode.

  // Live mode enforces ALLOWED_VAULT_REFS unless open signet mode is on.
  // Address validity still runs here so a malformed or foreign-network vault
  // is refused at connect, not only at broadcast.
  if (isLiveMode()) {
    if (env.vaultAllowlistEnforced()) {
      const allowed = env.allowedVaultRefs();
      if (allowed.length > 0 && !allowed.includes(vaultRef)) {
        return forbidden("Vault is not in ALLOWED_VAULT_REFS; refusing connection");
      }
    }
    const vaultCheck = checkVaultRef(vaultRef, env.network(), "live");
    if (!vaultCheck.ok) {
      return badRequest(`Vault reference rejected for ${env.network()}: ${vaultCheck.reason}`);
    }
  }

  // Best-effort real read of the operator's vault collateral via the Tachi SDK.
  let lockedSats: number | undefined;
  let liveReadOk = false;
  let readFailure: string | undefined;
  let binding: { matched: boolean; detail: string; baseUrl: string } | undefined;
  try {
    const snapshot = await readTachiSnapshot({ vaultAddress: vaultRef });
    lockedSats = snapshot.vault?.lockedSats;
    // `readComplete`, not merely "a vault block came back", is the honest test:
    // a response whose value fields this build cannot parse must not be reported as
    // a confirmed zero.
    liveReadOk = Boolean(snapshot.vault?.readComplete);
    if (snapshot.vault && !snapshot.vault.readComplete) readFailure = snapshot.vault.reason;
    binding = { matched: snapshot.binding.matched, detail: snapshot.binding.detail, baseUrl: snapshot.baseUrl };
  } catch (error) {
    liveReadOk = false;
    readFailure = error instanceof Error ? error.message : "daemon unreachable";
  }

  // LIVE mode reads are load-bearing, not decorative: the collateral number below
  // becomes the position's credit limit and the health the draw gate enforces. So a
  // failed read, or a daemon that says it is on another chain, is a refusal here
  // rather than a session opened on modeled numbers.
  if (isLiveMode() && env.liveRequiresChainRead()) {
    if (!liveReadOk) {
      return NextResponse.json(
        {
          error: "Live collateral read failed",
          detail: readFailure ?? "the Tachi daemon returned no readable locked-VTXO state",
          hint: "verify the daemon is reachable and TACHI_BASE_URL points at it; LIVE_REQUIRE_CHAIN_READ=false re-enables modeled collateral",
        },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    if (binding && !binding.matched) {
      return NextResponse.json(
        {
          error: "Daemon network does not match TACHI_NETWORK",
          detail: `${binding.baseUrl}: ${binding.detail}`,
          hint: "point TACHI_BASE_URL at a daemon for the configured network, or set TACHI_EXPECTED_CHAIN_ID",
        },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
  }

  // Debt-aware proof bound to this vault's position (restore-safe: reflects existing debt).
  // Per-visitor demo positions are a fixture-mode concept. In live mode the
  // demo-listed vault is a real vault: one position, ownership-bound restore.
  const demo = isDemoVault(vaultRef) && !isLiveMode();
  // Demo vaults are per-visitor: the position is keyed by the visitor session
  // key, so a second visitor gets a fresh demo position and can never see or
  // act on the first visitor debt, nonce, or receipts.
  const positionId = demo ? demoPositionId(vaultRef, sessionPublicKey) : positionIdForVault(vaultRef);
  const existing = await getPosition(positionId);
  const modeledCollateral = isLiveMode()
    ? (lockedSats ?? 0)
    : lockedSats && lockedSats > 0
      ? lockedSats
      : (existing?.collateralSats ?? 5000);
  // Honest collateral provenance (P1-5): fixture mode substituting modeled
  // sats (including a live read that confirmed ZERO locked sats) is
  // "modeled", never "live-chain-read", however healthy the read was.
  const collateralBasis = env.hatOracleUrl()
    ? ("oracle-attestation" as const)
    : isLiveMode() || (liveReadOk && (lockedSats ?? 0) > 0)
      ? ("live-chain-read" as const)
      : ("modeled" as const);
  let liveProof;
  try {
    liveProof = await fetchLiveLoanHealthProof({
      vaultRef,
      positionId,
      network: env.network(),
      debtUnits: existing?.totalDebtUnits ?? existing?.debtUnits ?? 0,
      collateralSats: modeledCollateral,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: "Live loan-health attestation unavailable",
        detail: error instanceof Error ? error.message : "health proof could not be derived",
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }

  // An unfunded vault has nothing to borrow against. Refuse the *fresh* connect with
  // the funding procedure rather than opening an empty position, but let a position
  // that already carries debt connect: its owner must always be able to repay.
  if (isLiveMode() && liveReadOk && (lockedSats ?? 0) <= 0 && (existing?.debtUnits ?? 0) === 0) {
    return NextResponse.json(
      {
        error: "Vault holds no locked VTXOs on this network",
        detail: `the daemon reports 0 locked sats for ${vaultRef}`,
        hint: "fund the vault on-chain and register the funding outpoint on the Tachi ledger first: scripts/operator-live.mts register <txid> [vout] (see docs/tachi-integration.md)",
      },
      { status: 409, headers: { "cache-control": "no-store" } },
    );
  }

  // Proof integrity is enforced HERE, at the boundary, the README/deployment
  // docs promise strict mode gates connect as well as every draw, so a proof
  // that fails verification (including a forged/allowlist-violating oracle
  // signature) must never open a session. Fails closed.
  const strictProofs = env.proofRelayPublicKeys().length > 0;
  if (!verifyNormalizedProof(liveProof)) {
    const reason = strictProofs
      ? "Loan-health proof failed signature verification against PROOF_RELAY_PUBLIC_KEYS"
      : "Loan-health proof failed verification";
    return badRequest(reason);
  }

  // Restoring ANY existing non-demo position grants control over its credit
  // line and receipts, so it must be proven, not assumed, debt or no debt:
  // a stranger who merely knows a vaultRef used to get a session on its
  // debt-free position, draw, and overwrite the restore pin, locking the
  // owner out. Reconnecting requires the pinned restore session key, a
  // bound BIP-322 ownership proof, or an admin token. Demo vaults stay
  // per-visitor reconnectable so judges and rehearsal visitors are never
  // locked out; a first connect to a new vault pins the restore key.
  // The public live showcase vault is the exception while it has no
  // outstanding debt: judges and refreshed browsers must be able to open a
  // session on the pre-filled address. Live Draw/Repay still require a real
  // Taurus-signed txHex, the restore pin is not rotated on that reconnect,
  // and any outstanding debt (or REQUIRE_OWNERSHIP_PROOF) closes the gate.
  // A BIP-322 signature alone proves control of SOME key, not of THIS vault.
  // Ownership counts only when the address is bound to the vault by the
  // operator env binding, the pinned position record, or (live mode) the
  // daemon vault record. Unbound signatures fail closed for debt restore.
  // The debt-restore gate, the connect mutation, and session issuance run
  // under the position lock with the position re-read inside it: a draw that
  // commits debt concurrently must not slip past a gate that read debt as
  // zero, and the connect write must not overwrite that commit.
  try {
    return await withPositionLock(positionId, async () => {
      const current = await getPosition(positionId);
      let ownershipBound = false;
      if (ownershipVerified && ownershipAddress && !demo) {
        ownershipBound = await ownershipBoundToVault({
          vaultRef,
          ownershipAddress,
          ownershipPublicKey,
          envBindings: env.vaultOwnershipBindings(),
          pinnedAddress: current?.ownershipAddress,
          daemonLookup:
            isLiveMode() && ownershipPublicKey
              ? async (userPublicKeyHex) => {
                  const client = new TachiHttpClient({ timeoutMs: env.liveRequestTimeoutMs() });
                  const list = await client.listVaults(userPublicKeyHex);
                  return (list.vaults ?? [])
                    .filter(
                      (v) =>
                        typeof v.user_key === "string" &&
                        v.user_key.toLowerCase().endsWith(ownershipPublicKey.xOnlyHex),
                    )
                    .map((v) => v.address);
                }
              : undefined,
        });
      }
      if (ownershipVerified && !ownershipBound && !demo) {
        ownershipVerified = false;
      }
      if (env.requireOwnershipProof() && isP2trAddress(vaultRef) && !ownershipBound) {
        return forbidden(
          "REQUIRE_OWNERSHIP_PROOF is enabled: connect requires a BIP-322 ownership proof bound to this vault " +
            "(VAULT_OWNERSHIP_BINDINGS, a pinned position record, or the daemon vault record via ownershipPublicKey)",
        );
      }
      // Restore credential pinned on first connect / ALLOW draw: the same
      // browser session key, proven by the possession proof above, restores
      // its own indebted position after a reload. A stranger's key does not
      // match the pin and stays 403. (REQUIRE_OWNERSHIP_PROOF above still
      // demands a bound BIP-322 proof when the operator enabled it.)
      const restoreKeyMatches = !demo && matchesRestoreKeyHash(current?.restoreKeyHash, sessionPublicKey);
      const outstandingDebt = current ? (current.totalDebtUnits ?? current.debtUnits) : 0;
      // In live mode a vault is unclaimed until someone proves control of it:
      // a bound BIP-322 proof, or an ALLOW draw (a chain-accepted transaction
      // signed by the vault key). While it is unclaimed and debt-free, any
      // browser may open a session, so nobody can squat it by connecting
      // first. The public showcase vault stays open whenever it has no debt.
      const claimed = Boolean(current?.restoreKeyHash || current?.ownershipAddress);
      const openReconnect =
        Boolean(current) &&
        isLiveMode() &&
        !env.requireOwnershipProof() &&
        outstandingDebt === 0 &&
        (!claimed || isPublicLiveShowcaseVault(vaultRef));
      const requiresOwnershipToRestore =
        current &&
        !demo &&
        !ownershipBound &&
        !restoreKeyMatches &&
        !hasAdminToken(request) &&
        !openReconnect;
      if (requiresOwnershipToRestore) {
        return forbidden(
          "This vault already has a position on record; connecting to it requires the pinned restore session key, a BIP-322 ownership proof bound to this vault (operator binding or daemon vault record), or an admin token",
        );
      }
      const position = await connectVault(vaultRef, lockedSats ?? 0, liveProof, {
        positionId,
        demo,
        sessionPublicKey,
        ownershipAddress: ownershipBound ? ownershipAddress : undefined,
        // Live: only a bound ownership proof claims the vault at connect.
        // Fixture: pin on first connect, since no chain signature exists.
        // Demo positions are per-visitor already and need no restore pin.
        restoreKeyHash:
          demo || (isLiveMode() && !ownershipBound) ? undefined : restoreKeyHashFor(sessionPublicKey),
        rotateRestoreKey: ownershipBound,
        collateralBasis,
      });
      const session = createSession({
        vaultRef,
        positionId: position.id,
        publicKey: sessionPublicKey,
        ownershipVerified,
        ownershipAddress: ownershipBound ? ownershipAddress : undefined,
      });
      if (isLiveMode() && ownershipBound) {
        revokeSessionsForPosition(position.id, session.token);
      }
      const presented = await observeAndPresent(position, protocolNow());
      return NextResponse.json(
        {
          ok: true,
          vaultRef,
          liveReadOk,
          lockedSats: lockedSats ?? null,
          restored: Boolean(current),
          demo,
          ownershipVerified,
          proofSource: liveProof.source ?? "unsigned",
          collateralBasis,
          // Modeled collateral is labeled modeled even when the chain read
          // itself succeeded (it confirmed zero locked sats).
          proofBasis: collateralBasis === "modeled" ? "modeled-collateral" : collateralBasis,
          position: presented.position,
          credit: presented.credit,
          sessionToken: session.token,
          sessionExpiresAt: new Date(session.expiresAt).toISOString(),
        },
        { headers: { "cache-control": "no-store" } },
      );    });
  } catch (error) {
    if (error instanceof PositionCapacityError) {
      return NextResponse.json({ error: "Position capacity reached", detail: error.message }, { status: 503 });
    }
    return storageUnavailable(error);
  }
}

export const POST = withStorageErrorHandling(postHandler);
