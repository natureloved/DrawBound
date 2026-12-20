/**
 * Canonical form of a vault ref or Bitcoin address. Leaf module: no imports,
 * so config, storage, auth, and routes can all share it.
 *
 * Bech32 addresses are case-insensitive encodings of the same bytes: the
 * all-uppercase form is the same address as the all-lowercase form. Treating
 * them as distinct strings minted a second position for one vault, bypassed
 * the per-visitor demo scoping (the demo list is lowercase) and bypassed the
 * debt-restore ownership gate. Every boundary canonicalizes through here:
 * connect, challenge, position lookup, session binding, allowlists, storage.
 *
 * Demo-pattern fixture refs are also lowercased, because demo detection is a
 * pattern match and a case variant must not escape it. Other fixture refs keep
 * their case: they are operator-chosen names, not address encodings.
 * Mixed-case bech32 is invalid per BIP-173 and is left untouched so the
 * address decoder can reject it rather than silently repairing it.
 */

// Address-like refs: a bech32 human-readable prefix plus alphanumeric data.
// The data charset is deliberately not restricted to the bech32 alphabet:
// rehearsal refs share the prefix shape, and identity canonicalization must
// not depend on whether the ref would decode as a real address.
const BECH32_ADDRESS_PATTERN = /^(bc|tb|bcrt)1[a-z0-9]+$/i;

/** Mixed-case bech32 is invalid per BIP-173 (all-lower or all-upper only). */
export function isMixedCaseBech32(ref: string): boolean {
  const trimmed = ref.trim();
  return (
    BECH32_ADDRESS_PATTERN.test(trimmed) &&
    trimmed !== trimmed.toLowerCase() &&
    trimmed !== trimmed.toUpperCase()
  );
}

export function canonicalVaultRef(ref: string): string {
  const trimmed = ref.trim();
  const lowered = trimmed.toLowerCase();
  if (BECH32_ADDRESS_PATTERN.test(trimmed) && (trimmed === lowered || trimmed === trimmed.toUpperCase())) {
    return lowered;
  }
  if (
    lowered.startsWith("vault:demo:") ||
    lowered.startsWith("tb1pdemo") ||
    lowered.includes("drawbound-demo")
  ) {
    return lowered;
  }
  return trimmed;
}

/** Ownership addresses are bech32 addresses; same canonicalization. */
export const canonicalAddress = canonicalVaultRef;
