import { checkVaultRef, type TachiLiveNetwork } from "@/lib/tachi/signet";
import { canonicalVaultRef } from "@/lib/wallet/address";

const NETWORKS: readonly TachiLiveNetwork[] = ["signet", "regtest", "mainnet"];

/**
 * Dynamic key read. A direct `process.env.NAME` access can be inlined at
 * build time; a variable key is left for the running server.
 */
function readEnv(source: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = source[name];
  return typeof value === "string" ? value : undefined;
}

function networkOf(source: NodeJS.ProcessEnv): TachiLiveNetwork {
  const raw = readEnv(source, "TACHI_NETWORK")?.trim() || "signet";
  return NETWORKS.includes(raw as TachiLiveNetwork) ? (raw as TachiLiveNetwork) : "signet";
}

function firstListEntry(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/**
 * Public P2TR address the /vault page may offer in live mode.
 *
 * Prefers `TACHI_VAULT_REF`. When that variable is unset or blank, uses the
 * first `ALLOWED_VAULT_REFS` entry and does not scan further. The result is
 * returned only when it is a canonical P2TR address for `TACHI_NETWORK`.
 * Private keys, bearer tokens, and fixture refs fail that check and are
 * omitted. Callers must read this after `connection()` so the value is taken
 * at request time.
 */
export function publicLiveVaultRef(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = readEnv(source, "TACHI_VAULT_REF")?.trim();
  const chosen = configured || firstListEntry(readEnv(source, "ALLOWED_VAULT_REFS"));
  if (!chosen) return undefined;
  const canonical = canonicalVaultRef(chosen);
  const check = checkVaultRef(canonical, networkOf(source), "live");
  if (!check.ok || check.kind !== "p2tr") return undefined;
  return canonical;
}

/**
 * True when `vaultRef` is the public live showcase address the /vault page
 * pre-fills. Judges reconnect to this vault from fresh browsers; other live
 * vaults keep the private restore gate.
 */
export function isPublicLiveShowcaseVault(
  vaultRef: string,
  source: NodeJS.ProcessEnv = process.env,
): boolean {
  const published = publicLiveVaultRef(source);
  return Boolean(published && published === canonicalVaultRef(vaultRef));
}
