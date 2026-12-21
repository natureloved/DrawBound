import { createHash, timingSafeEqual } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { deriveHealthProof } from "./derive";
import { bytesToHex, isHex } from "../wallet/canonical";
import type { LoanHealthProof } from "../domain/types";

/**
 * Reference HAT/RIP oracle signing core.
 *
 * Computes the debt-aware health attestation (same ratio as DrawBound's derived
 * proofs) and SIGNS the 32-byte digest with an oracle-held BIP-340 key. The
 * resulting proof carries signature + oraclePubkey, so DrawBound deployments
 * running strict mode (PROOF_RELAY_PUBLIC_KEYS) accept it while refusing any
 * unsigned self-derived attestation.
 *
 * The private key lives ONLY in the oracle process (see scripts/hat-oracle.ts);
 * DrawBound verifies with the public key alone.
 *
 * Signing-oracle hardening: this module is the last line before a signature
 * exists, so it refuses inputs a caller could use to mint health from
 * nothing, non-positive or non-integer collateral, negative debt, blank
 * identifiers, unknown networks. Collateral must come from a verified
 * locked-VTXO read (parseVerifiedLockedSats); modeled or caller-supplied
 * collateral is never signed. Transport auth (isOracleRequestAuthorized)
 * and the loopback bind live in scripts/hat-oracle.ts.
 */

export interface OracleAttestationRequest {
  vaultRef: string;
  positionId: string;
  network?: string;
  /**
   * Drawn debt in credit units, asserted by the authenticated caller. The
   * oracle cannot independently verify debt (it is DrawBound server state),
   * so the signed proof labels it debtBasis "caller-asserted" and binds the
   * figure into the digest; the app rejects proofs whose asserted debt does
   * not equal the position debt it asked about. A leaked oracle token can
   * therefore mint a healthy-looking proof for debt 0, but that proof is
   * useless against an indebted position: the debt figure will not match.
   */
  debtUnits?: number;
  /** Collateral sats observed from a verified locked-VTXO chain read. */
  collateralSats: number;
}

export interface OracleKey {
  privateKeyHex: string;
}

const ORACLE_NETWORKS = new Set(["signet", "regtest", "mainnet"]);

/**
 * Constant-time bearer-token check for attestation requests. Both sides are
 * hashed to a fixed width first so the comparison leaks neither length nor
 * prefix. A missing or short configured token authorizes nobody: the oracle
 * must fail closed, never fall back to unauthenticated signing.
 */
export function isOracleRequestAuthorized(
  authorizationHeader: string | null | undefined,
  configuredToken: string | undefined,
): boolean {
  if (!configuredToken || configuredToken.length < 32) return false;
  const presented = authorizationHeader?.startsWith("Bearer ")
    ? authorizationHeader.slice("Bearer ".length).trim()
    : "";
  if (!presented) return false;
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(presented), digest(configuredToken));
}

const AMOUNT_KEYS = ["amount", "amount_sat", "amount_sats", "amountSats", "value", "value_sats", "valueSats"] as const;

/**
 * Sum a daemon `/tachi_vtxoLocked` payload, or throw. Only a complete read
 * is signable: a missing vtxos array, an unreadable amount, a negative or
 * fractional amount, or a count that disagrees with the list all refuse.
 * Spent entries and entries explicitly marked unlocked do not count as
 * collateral. An empty list is a verified zero and returns 0; the caller
 * decides whether zero collateral may be signed (the reference oracle
 * refuses: there is nothing to attest).
 */
export function parseVerifiedLockedSats(payload: unknown): number {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("locked-VTXO response was not an object");
  }
  const record = payload as Record<string, unknown>;
  const raw = record.vtxos ?? record.vtxos_locked ?? record.locked_vtxos;
  if (!Array.isArray(raw)) {
    throw new Error("locked-VTXO response has no vtxos array");
  }
  if (record.count !== undefined && Number(record.count) !== raw.length) {
    throw new Error("locked-VTXO count disagrees with the vtxos list");
  }
  let total = 0;
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) {
      throw new Error("locked-VTXO entry was not an object");
    }
    const source = entry as Record<string, unknown>;
    if (source.spent === true || source.locked === false) continue;
    let sats: number | undefined;
    for (const key of AMOUNT_KEYS) {
      const value = source[key];
      if (value === undefined || value === null || value === "") continue;
      sats = typeof value === "number" ? value : Number(String(value));
      break;
    }
    if (sats === undefined || !Number.isInteger(sats) || sats < 0) {
      throw new Error("locked-VTXO entry has no readable non-negative integer amount");
    }
    total += sats;
  }
  return total;
}

/** Extract the advertised chain id from a daemon `/tachi_nodeInfo` payload. */
export function parseDaemonChainId(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) return "";
  const record = payload as Record<string, unknown>;
  const nested =
    typeof record.result === "object" && record.result !== null
      ? (record.result as Record<string, unknown>)
      : record;
  for (const key of ["chain_id", "chainId", "chain", "network_id", "networkId"]) {
    const value = nested[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const nodeInfo = nested.node_info ?? nested.nodeInfo;
  if (typeof nodeInfo === "object" && nodeInfo !== null) {
    return parseDaemonChainId(nodeInfo);
  }
  return "";
}

export function oraclePublicKey(privateKeyHex: string): string {
  const clean = privateKeyHex.trim().toLowerCase().replace(/^0x/, "");
  if (!isHex(clean, 32)) throw new Error("Oracle private key must be 32-byte hex");
  return bytesToHex(schnorr.getPublicKey(hexToBytes(clean)));
}

/** Build and sign a strict-mode health attestation for a vault/position. */
export function buildSignedHealthAttestation(
  request: OracleAttestationRequest,
  oracle: OracleKey,
  now: Date = new Date(),
): LoanHealthProof {
  const privateKeyHex = oracle.privateKeyHex.trim().toLowerCase().replace(/^0x/, "");
  if (!isHex(privateKeyHex, 32)) throw new Error("Oracle private key must be 32-byte hex");
  if (!request.vaultRef?.trim() || !request.positionId?.trim()) {
    throw new Error("vaultRef and positionId are required");
  }
  if (request.network !== undefined && !ORACLE_NETWORKS.has(request.network)) {
    throw new Error(`unknown oracle network: ${request.network}`);
  }
  // Zero or modeled collateral must never become a signed health claim. The
  // derive layer has a fixture rehearsal floor for unsigned proofs; a signed
  // attestation gets no such floor, so refuse here instead of signing it.
  if (!Number.isInteger(request.collateralSats) || request.collateralSats <= 0) {
    throw new Error("refusing to sign attestation without verified positive collateral");
  }
  const debtUnits = request.debtUnits ?? 0;
  if (!Number.isInteger(debtUnits) || debtUnits < 0) {
    throw new Error("debtUnits must be a non-negative integer");
  }

  const proof = deriveHealthProof(
    {
      id: request.positionId,
      vaultRef: request.vaultRef,
      collateralSats: request.collateralSats,
      debtUnits,
    },
    { network: request.network, now, source: "oracle", debtBasis: "caller-asserted" },
  );

  const signature = bytesToHex(schnorr.sign(hexToBytes(proof.digest), hexToBytes(privateKeyHex)));
  return {
    ...proof,
    signature,
    oraclePubkey: oraclePublicKey(privateKeyHex),
  };
}
