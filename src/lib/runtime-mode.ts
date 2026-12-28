import { connection } from "next/server";
import { isLiveMode } from "@/lib/tachi";
import { publicLiveVaultRef } from "@/lib/public-live-vault";
import { publicLiveSigningConfig, type LiveSigningPublicConfig } from "@/lib/tachi/live-signing";
import { env } from "@/lib/config/env";

/**
 * Runtime adapter mode for UI copy.
 *
 * Pages must call this (or `connection()`) so Next.js does not bake fixture
 * labels into a static prerender at Docker build time, when live env is unset.
 */
export async function readRuntimeLiveMode(): Promise<boolean> {
  await connection();
  return isLiveMode();
}

export type VaultConnectConfig = {
  live: boolean;
  /** Public P2TR address. Absent when unset or not a vault address. */
  liveVaultRef?: string;
  /** True when live visitors may paste any valid signet P2TR vault. */
  allowAnySignetVault?: boolean;
  /** Public keys and amount units for browser wallet signing. Never includes secrets. */
  liveSigning?: LiveSigningPublicConfig;
  /** Configured chain, used to scope the live signet per-draw test cap. */
  network: "signet" | "regtest" | "mainnet";
  /** Live DRAW obligation ceiling in sats. Same value as /api/health policy.maxTestSats. */
  maxTestSats: number;
};

/**
 * Request-time config for the /vault connect form.
 *
 * `connection()` runs before either env read so Next.js cannot inline
 * `TACHI_VAULT_REF` or `ALLOWED_VAULT_REFS` during `next build`. The page
 * stays dynamically rendered. `liveVaultRef` is a public P2TR address only.
 */
export async function readVaultConnectConfig(): Promise<VaultConnectConfig> {
  await connection();
  const live = isLiveMode();
  const liveVaultRef = publicLiveVaultRef();
  const allowAnySignetVault = live && env.allowAnySignetVault() && env.network() !== "mainnet";
  const liveSigning = publicLiveSigningConfig();
  return {
    live,
    ...(liveVaultRef ? { liveVaultRef } : {}),
    ...(allowAnySignetVault ? { allowAnySignetVault: true } : {}),
    ...(liveSigning ? { liveSigning } : {}),
    network: env.network(),
    maxTestSats: env.maxTestSats(),
  };
}
