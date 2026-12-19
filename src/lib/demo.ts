import { createHash } from "node:crypto";
import { canonicalVaultRef } from "@/lib/wallet/address";

/**
 * Per-visitor demo scoping.
 *
 * Demo vaults are shared rehearsal fixtures, so a demo position is keyed by
 * the visitor session public key: two visitors on the same demo vault get
 * independent positions and can never see or act on each other debt, nonce,
 * or receipts. Detection and id derivation both canonicalize first, so an
 * uppercase bech32 spelling of a demo vault lands in the same per-visitor
 * scope instead of escaping into a shared position.
 */

export const KNOWN_DEMO_VAULTS = new Set([
  "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3", // UI default demo vault
  "tb1pg9pp730v2mjw6833kgvmkmn7l35whpyzaxsljzyn537cjyyn3j8qtw7lsv", // TACHI_VAULT_REF demo
  "vault:taurus:signet:drawbound-demo",
]);

export function isDemoVault(ref: string): boolean {
  const canonical = canonicalVaultRef(ref);
  if (KNOWN_DEMO_VAULTS.has(canonical)) return true;
  const lowered = canonical.toLowerCase();
  return lowered.startsWith("vault:demo:") || lowered.startsWith("tb1pdemo") || lowered.includes("drawbound-demo");
}

/** Per-visitor demo position id: demo visitors never share a position. */
export function demoPositionId(vaultRef: string, sessionPublicKey: string): string {
  const canonical = canonicalVaultRef(vaultRef);
  const key = sessionPublicKey.trim().toLowerCase();
  return `pos_demo_${createHash("sha256").update(`${canonical}:${key}`, "utf8").digest("hex").slice(0, 32)}`;
}
