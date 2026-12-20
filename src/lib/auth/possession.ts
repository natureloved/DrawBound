import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalVaultRef } from "@/lib/wallet/address";
import { isHex, verifyCanonical } from "@/lib/wallet/canonical";

/**
 * Session-key possession proof for connect.
 *
 * Connect used to register any session public key a caller named. Anyone who
 * learned a visitor public key (it is not a secret) could connect with it,
 * receive a session token bound to that visitor per-visitor demo position,
 * and read its position and receipts with the token alone. Connect now
 * requires a Schnorr signature, by the matching private key, over a
 * single-use challenge bound to the canonical vault ref and the public key:
 *
 *   DrawBound:v1:connect:<vaultRef>:<sessionPublicKey>:<nonce>
 *
 * The challenge is issued by POST /api/wallet/challenge when the caller
 * includes sessionPublicKey, and consumed exactly once by connect.
 */

export const POSSESSION_CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_TRACKED_CHALLENGES = 10_000;

interface PossessionRecord {
  vaultRef: string;
  sessionPublicKey: string;
  expiresAt: number;
}

const CHALLENGES = new Map<string, PossessionRecord>();

export function possessionChallengeMessage(vaultRef: string, sessionPublicKey: string, nonce: string): string {
  if (!/^[0-9a-f]{16,64}$/.test(nonce)) {
    throw new Error("possession nonce must be 8-32 bytes of hex");
  }
  if (!isHex(sessionPublicKey, 32)) {
    throw new Error("sessionPublicKey must be a 32-byte x-only hex key");
  }
  return `DrawBound:v1:connect:${canonicalVaultRef(vaultRef)}:${sessionPublicKey.toLowerCase()}:${nonce}`;
}

function sweepExpired(now: number): void {
  for (const [nonce, record] of CHALLENGES) {
    if (record.expiresAt <= now) CHALLENGES.delete(nonce);
  }
}

export interface IssuedPossessionChallenge {
  challenge: string;
  nonce: string;
  expiresAt: string;
}

export function issuePossessionChallenge(
  vaultRef: string,
  sessionPublicKey: string,
  now = Date.now(),
): IssuedPossessionChallenge {
  sweepExpired(now);
  if (CHALLENGES.size >= MAX_TRACKED_CHALLENGES) {
    // Hard cap: evict the oldest outstanding challenges rather than growing.
    const ordered = [...CHALLENGES.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (const [nonce] of ordered.slice(0, CHALLENGES.size - MAX_TRACKED_CHALLENGES + 1)) {
      CHALLENGES.delete(nonce);
    }
  }
  const canonical = canonicalVaultRef(vaultRef);
  const publicKey = sessionPublicKey.trim().toLowerCase();
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = now + POSSESSION_CHALLENGE_TTL_MS;
  CHALLENGES.set(nonce, { vaultRef: canonical, sessionPublicKey: publicKey, expiresAt });
  return {
    challenge: possessionChallengeMessage(canonical, publicKey, nonce),
    nonce,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

/**
 * Consume a possession challenge and verify the signature. Single-use: the
 * nonce is burned on any presentation for the bound vault and key, so a
 * captured signature cannot be replayed. Returns true only for a valid
 * signature by the claimed session key.
 */
export function verifyPossessionProof(input: {
  vaultRef: string;
  sessionPublicKey: string;
  nonce: string;
  signature: string;
  now?: number;
}): boolean {
  const record = CHALLENGES.get(input.nonce);
  if (!record) return false;
  const now = input.now ?? Date.now();
  if (record.expiresAt <= now) {
    CHALLENGES.delete(input.nonce);
    return false;
  }
  if (record.vaultRef !== canonicalVaultRef(input.vaultRef)) return false;
  if (record.sessionPublicKey !== input.sessionPublicKey.trim().toLowerCase()) return false;
  CHALLENGES.delete(input.nonce);
  const message = possessionChallengeMessage(record.vaultRef, record.sessionPublicKey, input.nonce);
  return verifyCanonical(message, input.signature, record.sessionPublicKey);
}

/** Hash pinned on a position to recognize its restore session key. */
export function restoreKeyHashFor(sessionPublicKey: string): string {
  return createHash("sha256")
    .update(`drawbound-restore-key-v1:${sessionPublicKey.trim().toLowerCase()}`, "utf8")
    .digest("hex");
}

/** Constant-time check that a presented session key is the pinned restore key. */
export function matchesRestoreKeyHash(pinnedHash: string | undefined, sessionPublicKey: string): boolean {
  if (!pinnedHash || !isHex(sessionPublicKey.trim().toLowerCase(), 32)) return false;
  const presented = Buffer.from(restoreKeyHashFor(sessionPublicKey), "hex");
  const pinned = Buffer.from(pinnedHash, "hex");
  return presented.length === pinned.length && timingSafeEqual(presented, pinned);
}

/** Test helper: drop every issued possession challenge. */
export function clearPossessionChallenges(): void {
  CHALLENGES.clear();
}
