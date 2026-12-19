import { randomBytes } from "node:crypto";
import { Address, Signer, Verifier } from "bip322-js";
import { isP2trAddress as isP2trDecoded } from "@/lib/wallet/bech32";
import { canonicalVaultRef } from "@/lib/wallet/address";

/**
 * BIP-322 vault ownership proof.
 *
 * A connect request MAY prove control of the vault's user key: the operator
 * requests a single-use challenge, signs it with the vault user key (BIP-322
 * simple signature, single-key-spend P2TR path), and presents the signature
 * plus the ownership address (the key-path P2TR of that key).
 *
 * What this proves: the signer holds the private key behind `ownershipAddress`.
 * The challenge message embeds the vaultRef, so the proof attests that THIS key
 * claims THAT vault. Deriving both the vault address and the ownership address
 * from the same user key (scripts/operator-live.mts `derive`) makes the binding
 * by construction; deriving them independently makes it an attestation.
 * Verify with `Verifier.verifySignature(..., true)` — strict, no loose BIP-137.
 */

export const OWNERSHIP_CHALLENGE_TTL_MS = 10 * 60_000;

const CHALLENGES = new Map<string, { vaultRef: string; expiresAt: number }>();
const MAX_TRACKED_CHALLENGES = 10_000;

export function ownershipChallengeMessage(vaultRef: string, nonce: string): string {
  if (!vaultRef || /[\s\u0000-\u001f\u007f]/.test(vaultRef)) {
    throw new Error("vaultRef must be a non-empty string without whitespace or control characters");
  }
  if (!/^[0-9a-f]{16,64}$/.test(nonce)) {
    throw new Error("ownership nonce must be 8-32 bytes of hex");
  }
  return `DrawBound:v1:ownership:${canonicalVaultRef(vaultRef)}:${nonce}`;
}

function sweepExpired(now = Date.now()): void {
  for (const [nonce, record] of CHALLENGES) {
    if (record.expiresAt <= now) CHALLENGES.delete(nonce);
  }
}

export interface IssuedChallenge {
  challenge: string;
  nonce: string;
  expiresAt: string;
}

/** Issue a single-use ownership challenge bound to a vault ref. */
export function issueOwnershipChallenge(vaultRef: string, now = Date.now()): IssuedChallenge {
  sweepExpired(now);
  if (CHALLENGES.size >= MAX_TRACKED_CHALLENGES) {
    const ordered = [...CHALLENGES.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (const [old] of ordered.slice(0, CHALLENGES.size - MAX_TRACKED_CHALLENGES + 1)) CHALLENGES.delete(old);
  }
  const canonical = canonicalVaultRef(vaultRef);
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = now + OWNERSHIP_CHALLENGE_TTL_MS;
  CHALLENGES.set(nonce, { vaultRef: canonical, expiresAt });
  return {
    challenge: ownershipChallengeMessage(canonical, nonce),
    nonce,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

/**
 * Consume a challenge: valid only for the same vault ref, unexpired, and once.
 * A wrong-vaultRef attempt does NOT burn the challenge; expired records are
 * dropped on access. Returns the canonical challenge message to verify
 * against, or null.
 */
export function consumeOwnershipChallenge(
  nonce: string,
  vaultRef: string,
  now = Date.now(),
): string | null {
  const record = CHALLENGES.get(nonce);
  if (!record) return null;
  if (record.expiresAt <= now) {
    CHALLENGES.delete(nonce);
    return null;
  }
  if (record.vaultRef !== canonicalVaultRef(vaultRef)) return null;
  CHALLENGES.delete(nonce);
  return ownershipChallengeMessage(record.vaultRef, nonce);
}

/** Test helper: drop every issued challenge. */
export function clearOwnershipChallenges(): void {
  CHALLENGES.clear();
}

/**
 * Verify a BIP-322 simple signature (strict — loose BIP-137 is disabled) of a
 * challenge message against the claimed ownership address.
 */
export function verifyOwnershipSignature(input: {
  challengeMessage: string;
  ownershipAddress: string;
  signatureBase64: string;
}): boolean {
  try {
    return Verifier.verifySignature(
      canonicalVaultRef(input.ownershipAddress),
      input.challengeMessage,
      input.signatureBase64,
      true,
    );
  } catch {
    return false;
  }
}

/**
 * True when the value is a *decodable* bech32m witness-v1 address.
 *
 * This used to delegate to bip322-js's `Address.isP2TR`, which only sniffs the
 * prefix: it answers true for "tb1pINVALID…", a string that is not even in the
 * bech32 character set. The ownership gate takes that answer as "this is the
 * vault's address", so the check now decodes the address for real (charset,
 * checksum, witness version, program length) via the local BIP-173/350 decoder.
 * Pass `expectedHrp` ("tb" for signet, "bcrt" for regtest, "bc" for mainnet) to
 * pin the network as well.
 */
export function isP2trAddress(value: string, expectedHrp?: "bc" | "tb" | "bcrt"): boolean {
  return isP2trDecoded(value, expectedHrp);
}

/**
 * Derive the key-path (single-key-spend) P2TR ownership address for a pubkey.
 * This is the address whose key signs ownership challenges — NOT the vault
 * address itself (a Taurus vault P2TR commits to script leaves and cannot
 * produce BIP-322 simple signatures).
 */
export function deriveOwnershipAddress(
  compressedPubkey: Uint8Array | Buffer,
  network: "mainnet" | "testnet" | "regtest" = "testnet",
): string {
  const addresses = Address.convertPubKeyIntoAddress(Buffer.from(compressedPubkey), "p2tr");
  return addresses[network];
}

export interface OwnershipPublicKey {
  /** 33-byte compressed pubkey hex (02/03 prefix) — the daemon user identifier. */
  compressedHex: string;
  /** 32-byte x-only pubkey hex. */
  xOnlyHex: string;
}

/**
 * Normalize a presented ownership public key (compressed 33-byte or x-only
 * 32-byte hex) or return null. The daemon indexes vaults by user KEY hex
 * (`/tachi_listVaults?user=<pubkey>`), never by address: an ownership
 * address is a tweaked output key, from which the internal user key cannot
 * be recovered, so a binding lookup keyed by address can never match. The
 * key must therefore be presented explicitly and proven to derive the
 * ownership address (ownershipAddressMatchesPublicKey) before any lookup.
 */
export function normalizeOwnershipPublicKey(value: string): OwnershipPublicKey | null {
  const clean = value.trim().toLowerCase().replace(/^0x/, "");
  if (/^(02|03)[0-9a-f]{64}$/.test(clean)) {
    return { compressedHex: clean, xOnlyHex: clean.slice(2) };
  }
  if (/^[0-9a-f]{64}$/.test(clean)) {
    // Taproot tweak depends only on the x-only key, so the even-parity
    // compressed form derives the same key-path address.
    return { compressedHex: `02${clean}`, xOnlyHex: clean };
  }
  return null;
}

/** True when the public key derives exactly this key-path ownership address. */
export function ownershipAddressMatchesPublicKey(
  ownershipAddress: string,
  publicKey: OwnershipPublicKey,
  network: "mainnet" | "testnet" | "regtest" = "testnet",
): boolean {
  try {
    const derived = deriveOwnershipAddress(Buffer.from(publicKey.compressedHex, "hex"), network);
    return derived.toLowerCase() === ownershipAddress.trim().toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Sign an ownership challenge with a private key (hex or WIF). Used by the
 * operator tooling; the server never sees the private key.
 */
export function signOwnershipChallenge(input: {
  challengeMessage: string;
  ownershipAddress: string;
  privateKeyWif: string;
}): string {
  return Signer.sign(input.privateKeyWif, input.ownershipAddress, input.challengeMessage);
}

/**
 * Is `ownershipAddress` bound to `vaultRef` by an authoritative source?
 * Sources, in order: operator env binding, the position record pin, and
 * (live mode only, via injected lookup) the daemon vault record listing
 * this vault under the ownership key. A bare BIP-322 signature from an
 * unrelated key is NOT a binding and returns false.
 *
 * The daemon lookup is keyed by the ownership PUBLIC KEY (compressed hex),
 * because that is the identifier `/tachi_listVaults?user=` indexes. It used
 * to receive the ownership address, which the daemon has never heard of, so
 * the daemon binding silently never matched. Callers must only supply the
 * lookup after proving the key derives the ownership address; without a
 * presented key there is no daemon lookup at all.
 */
export async function ownershipBoundToVault(input: {
  vaultRef: string;
  ownershipAddress: string;
  ownershipPublicKey?: OwnershipPublicKey;
  envBindings?: Record<string, string>;
  pinnedAddress?: string;
  daemonLookup?: (userPublicKeyHex: string) => Promise<string[]>;
}): Promise<boolean> {
  const wanted = canonicalVaultRef(input.ownershipAddress);
  const envBound = input.envBindings?.[canonicalVaultRef(input.vaultRef)];
  if (envBound) return canonicalVaultRef(envBound) === wanted;
  if (input.pinnedAddress) return canonicalVaultRef(input.pinnedAddress) === wanted;
  if (input.daemonLookup && input.ownershipPublicKey) {
    try {
      const vaults = await input.daemonLookup(input.ownershipPublicKey.compressedHex);
      return vaults.some((v) => canonicalVaultRef(v) === canonicalVaultRef(input.vaultRef));    } catch {
      return false;
    }
  }
  return false;
}
