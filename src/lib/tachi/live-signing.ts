import { env } from "@/lib/config/env";
import { isLiveMode } from "@/lib/tachi";

/**
 * Public live-signing parameters for the browser terminal.
 *
 * Only public keys and fee/amount units belong here. Private keys, mnemonics,
 * API keys, and session secrets must never be included.
 */
export type LiveSigningPublicConfig = {
  network: "signet" | "regtest" | "mainnet";
  creditUnitSats: number;
  liveMaxFeeSats: number;
  /** Exact fee the Taurus Vault extension will attach, in sats. */
  feeSats: number;
  /** Lender x-only pubkey that must receive live REPAY principal. */
  lenderXonlyPubkey: string | null;
};

/** Recorded live draws used a 1,000-sat fee; stay inside the server and extension caps. */
const PREFERRED_LIVE_FEE_SATS = 1000;
/** TAURUS Vault 1.5.0 rejects ledger-transfer fees above 10,000 sats. */
const EXTENSION_MAX_FEE_SATS = 10_000;

export function liveSigningFeeSats(liveMaxFeeSats = env.liveMaxFeeSats()): number {
  return Math.max(1, Math.min(PREFERRED_LIVE_FEE_SATS, liveMaxFeeSats, EXTENSION_MAX_FEE_SATS));
}

export function publicLiveSigningConfig(): LiveSigningPublicConfig | null {
  if (!isLiveMode()) return null;
  const liveMaxFeeSats = env.liveMaxFeeSats();
  return {
    network: env.network(),
    creditUnitSats: env.creditUnitSats(),
    liveMaxFeeSats,
    feeSats: liveSigningFeeSats(liveMaxFeeSats),
    lenderXonlyPubkey: env.lenderXonlyPubkey() ?? null,
  };
}
