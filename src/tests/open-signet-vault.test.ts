import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const VAULT = "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3";
const OTHER_SIGNET = "tb1pg9pp730v2mjw6833kgvmkmn7l35whpyzaxsljzyn537cjyyn3j8qtw7lsv";
const MAINNET_VAULT = "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297";
const MALFORMED = "tb1p0000000000000000000000000000000000000000000000000000abcd";

const daemon = vi.hoisted(() => ({
  lockedSats: 5000,
}));

vi.mock("@/lib/tachi/read-only", () => ({
  readTachiSnapshot: vi.fn(async (options: { vaultAddress?: string } = {}) => ({
    observedAt: new Date().toISOString(),
    network: "signet",
    baseUrl: "https://stub-daemon.test",
    health: { status: "ok", advertisedValidators: 7 },
    node: { chainId: "tachi-signet-1", network: "signet", version: "0.39.0", syncStatus: "synced", latestBlockHeight: 322642, peers: 5 },
    liveValidators: { connected: 7, totalKnown: 7 },
    quorum: { source: "consensus", threshold: 5, validatorCount: 7, secp256k1Count: 7, totalConsensusValidators: 7 },
    vault: {
      address: options.vaultAddress ?? VAULT,
      lockedVtxoCount: daemon.lockedSats > 0 ? 1 : 0,
      lockedSats: daemon.lockedSats,
      readComplete: true,
      reason: "1 locked VTXO(s)",
    },
    binding: {
      expectedChainId: "tachi-signet-1",
      advertisedChainId: "tachi-signet-1",
      matched: true,
      detail: 'daemon chain id "tachi-signet-1" matches',
    },
    policy: {
      mode: "live",
      liveReadsEnabled: true,
      liveWritesEnabled: true,
      killSwitch: false,
      mainnetAllowed: false,
      liveReadRequired: true,
      networkAttestationRequired: true,
    },
  })),
}));

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-open-signet-"));

import { POST as connectPost } from "@/app/api/wallet/connect/route";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { clearSessions } from "@/lib/auth/sessions";
import { env, validateEnv, validatePolicy } from "@/lib/config/env";
import { clearRateLimits } from "@/lib/security/rate-limit";
import { resetStore } from "@/lib/store";
import { LiveTachiAdapter } from "@/lib/tachi/live-adapter";
import type { LiveChainClient } from "@/lib/tachi/live-client";
import { configReadiness } from "@/lib/tachi/readiness";
import { resetNetworkAttestationCache } from "@/lib/tachi/signet";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";

const LIVE_BOOT = {
  LIVE_TACHI_ENABLED: "true",
  DB_BACKEND: "sqlite",
  TACHI_NETWORK: "signet",
  TACHI_VAULT_REF: VAULT,
  HAT_ORACLE_URL: "http://127.0.0.1:3109",
  HAT_ORACLE_AUTH_TOKEN: "t".repeat(48),
  PROOF_RELAY_PUBLIC_KEYS: "11".repeat(32),
} as unknown as NodeJS.ProcessEnv;

const ENV_KEYS = [
  "LIVE_TACHI_ENABLED",
  "PROOF_MODE",
  "KILL_SWITCH",
  "TACHI_VAULT_REF",
  "ALLOWED_VAULT_REFS",
  "ALLOW_ANY_SIGNET_VAULT",
  "TACHI_NETWORK",
  "HAT_ORACLE_URL",
  "HAT_ORACLE_AUTH_TOKEN",
  "PROOF_RELAY_PUBLIC_KEYS",
  "LIVE_REQUIRE_CHAIN_READ",
  "MAX_TEST_SATS",
  "CREDIT_UNIT_SATS",
  "LENDER_XONLY_PUBKEY",
  "SESSION_SECRET",
  "ADMIN_TOKEN",
] as const;

function jsonRequest(body: unknown): Request {
  return new Request("http://localhost/api/wallet/connect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function connectVault(vaultRef: string) {
  const kp = generateSessionKeypair();
  const possession = issuePossessionChallenge(vaultRef, kp.publicKey);
  const response = await connectPost(
    jsonRequest({
      vaultRef,
      sessionPublicKey: kp.publicKey,
      possessionNonce: possession.nonce,
      possessionSignature: signCanonical(possession.challenge, kp.privateKey),
    }),
  );
  return { response, data: (await response.json()) as Record<string, unknown> };
}

function stubClient(): LiveChainClient {
  return {
    baseUrl: "https://stub-daemon.test",
    getLockedVtxos: async (vault: string) => ({
      vault,
      count: 1,
      vtxos: [{ id: "vtxo1", amount: 4200 }],
    }),
    broadcastTxSync: async () => ({ result: { code: 0, hash: "abc", log: "" } }),
    getNodeInfo: async () => ({
      chain_id: "tachi-signet-1",
      network: "signet",
      version: "0.39.0",
      latest_block_height: 322642,
      sync_status: "synced",
    }),
    decodeTransaction: async () => ({}),
    listVaults: async () => ({ vaults: [] }),
    getAddressVtxos: async () => ({ vtxos: [] }),
    getTransaction: async () => ({ state: "committed" }),
  };
}

describe("ALLOW_ANY_SIGNET_VAULT boot policy", () => {
  it("defaults to false and keeps the strict allowlist requirement", () => {
    expect(validateEnv({} as NodeJS.ProcessEnv).ALLOW_ANY_SIGNET_VAULT).toBe("false");
    expect(() => validatePolicy({ ...LIVE_BOOT, ALLOWED_VAULT_REFS: "" })).toThrow(/ALLOWED_VAULT_REFS/);
    expect(() => validatePolicy({ ...LIVE_BOOT, ALLOWED_VAULT_REFS: VAULT })).not.toThrow();
  });

  it("allows an empty allowlist on signet when the flag is true, and still requires TACHI_VAULT_REF", () => {
    expect(() =>
      validatePolicy({
        ...LIVE_BOOT,
        ALLOW_ANY_SIGNET_VAULT: "true",
        ALLOWED_VAULT_REFS: "",
      }),
    ).not.toThrow();
    expect(() =>
      validatePolicy({
        ...LIVE_BOOT,
        ALLOW_ANY_SIGNET_VAULT: "true",
        ALLOWED_VAULT_REFS: "",
        TACHI_VAULT_REF: "",
      }),
    ).toThrow(/TACHI_VAULT_REF/);
  });

  it("still validates provided allowlist entries when open signet mode is on", () => {
    expect(() =>
      validatePolicy({
        ...LIVE_BOOT,
        ALLOW_ANY_SIGNET_VAULT: "true",
        ALLOWED_VAULT_REFS: MAINNET_VAULT,
      }),
    ).toThrow(/ALLOWED_VAULT_REFS/);
  });

  it("allows an empty allowlist on regtest when the flag is true", () => {
    expect(() =>
      validatePolicy({
        ...LIVE_BOOT,
        TACHI_NETWORK: "regtest",
        TACHI_VAULT_REF: "bcrt1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqm3usuw",
        ALLOW_ANY_SIGNET_VAULT: "true",
        ALLOWED_VAULT_REFS: "",
      }),
    ).not.toThrow();
  });

  it("refuses ALLOW_ANY_SIGNET_VAULT=true on mainnet", () => {
    expect(() =>
      validatePolicy({
        ...LIVE_BOOT,
        TACHI_NETWORK: "mainnet",
        TACHI_EXPECTED_CHAIN_ID: "tachi-mainnet-1",
        TACHI_VAULT_REF: MAINNET_VAULT,
        ALLOWED_VAULT_REFS: MAINNET_VAULT,
        ALLOW_ANY_SIGNET_VAULT: "true",
      }),
    ).toThrow(/ALLOW_ANY_SIGNET_VAULT/);
    expect(() =>
      validatePolicy({
        TACHI_NETWORK: "mainnet",
        ALLOW_ANY_SIGNET_VAULT: "true",
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/mainnet/);
  });

  it("rejects a non-boolean ALLOW_ANY_SIGNET_VAULT value", () => {
    expect(() => validateEnv({ ALLOW_ANY_SIGNET_VAULT: "yes" } as unknown as NodeJS.ProcessEnv)).toThrow(
      /Invalid environment configuration/,
    );
  });
});

describe("ALLOW_ANY_SIGNET_VAULT live gates", () => {
  beforeEach(async () => {
    process.env.LIVE_TACHI_ENABLED = "true";
    process.env.PROOF_MODE = "live";
    process.env.KILL_SWITCH = "false";
    process.env.TACHI_NETWORK = "signet";
    process.env.TACHI_VAULT_REF = VAULT;
    process.env.ALLOWED_VAULT_REFS = VAULT;
    process.env.LIVE_REQUIRE_CHAIN_READ = "true";
    process.env.MAX_TEST_SATS = "5000";
    process.env.CREDIT_UNIT_SATS = "10";
    delete process.env.ALLOW_ANY_SIGNET_VAULT;
    delete process.env.HAT_ORACLE_URL;
    delete process.env.PROOF_RELAY_PUBLIC_KEYS;
    daemon.lockedSats = 5000;
    await resetStore();
    clearSessions();
    clearRateLimits();
    resetNetworkAttestationCache();
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    clearSessions();
    await resetStore();
    resetNetworkAttestationCache();
  });

  it("defaults to strict ALLOWED_VAULT_REFS enforcement on connect and the live adapter", async () => {
    expect(env.allowAnySignetVault()).toBe(false);
    expect(env.vaultAllowlistEnforced()).toBe(true);

    const denied = await connectVault(OTHER_SIGNET);
    expect(denied.response.status).toBe(403);
    expect(String(denied.data.detail)).toMatch(/ALLOWED_VAULT_REFS/);

    const adapter = new LiveTachiAdapter({ client: stubClient(), sleep: async () => {} });
    await expect(adapter.readVault(OTHER_SIGNET)).rejects.toThrow(/ALLOWED_VAULT_REFS/);
    await expect(adapter.readVault(VAULT)).resolves.toMatchObject({ vaultRef: VAULT, readOk: true });
  });

  it("lets any valid signet P2TR vault connect and pass live adapter policy when the flag is true", async () => {
    process.env.ALLOW_ANY_SIGNET_VAULT = "true";
    process.env.ALLOWED_VAULT_REFS = "";
    expect(env.allowAnySignetVault()).toBe(true);
    expect(env.vaultAllowlistEnforced()).toBe(false);

    const opened = await connectVault(OTHER_SIGNET);
    expect(opened.response.status).toBe(200);
    expect(opened.data.ok).toBe(true);
    expect(opened.data.vaultRef).toBe(OTHER_SIGNET);

    const adapter = new LiveTachiAdapter({ client: stubClient(), sleep: async () => {} });
    await expect(adapter.readVault(OTHER_SIGNET)).resolves.toMatchObject({ vaultRef: OTHER_SIGNET, funded: true });
    await expect(
      adapter.submitCreditTransition({
        positionId: "pos_open",
        action: "DRAW",
        amount: 1000,
        vaultRef: OTHER_SIGNET,
        txHex: `02000000000101${"ab".repeat(80)}`,
      }),
    ).rejects.toThrow(/above MAX_TEST_SATS=5000/);
  });

  it("still rejects malformed and mainnet vaults on connect and the live adapter in open signet mode", async () => {
    process.env.ALLOW_ANY_SIGNET_VAULT = "true";
    process.env.ALLOWED_VAULT_REFS = "";

    const malformed = await connectVault(MALFORMED);
    expect(malformed.response.status).toBe(400);
    expect(String(malformed.data.detail)).toMatch(/rejected for signet/);

    const mainnet = await connectVault(MAINNET_VAULT);
    expect(mainnet.response.status).toBe(400);
    expect(String(mainnet.data.detail)).toMatch(/bc taproot address/);

    const adapter = new LiveTachiAdapter({ client: stubClient(), sleep: async () => {} });
    await expect(adapter.readVault(MALFORMED)).rejects.toThrow(/not a valid bech32m|checksum/);
    await expect(adapter.readVault(MAINNET_VAULT)).rejects.toThrow(/bc taproot address/);
  });

  it("does not skip the allowlist on mainnet even if the flag is set at runtime", async () => {
    process.env.ALLOW_ANY_SIGNET_VAULT = "true";
    process.env.TACHI_NETWORK = "mainnet";
    process.env.ALLOW_MAINNET = "true";
    process.env.ALLOWED_VAULT_REFS = MAINNET_VAULT;
    expect(env.vaultAllowlistEnforced()).toBe(true);
    delete process.env.ALLOW_MAINNET;
  });

  it("marks the allowlist readiness check ok in open signet mode", () => {
    process.env.ALLOW_ANY_SIGNET_VAULT = "true";
    process.env.ALLOWED_VAULT_REFS = "";
    process.env.HAT_ORACLE_URL = "http://127.0.0.1:3109";
    process.env.HAT_ORACLE_AUTH_TOKEN = "t".repeat(48);
    process.env.PROOF_RELAY_PUBLIC_KEYS = "11".repeat(32);
    process.env.LENDER_XONLY_PUBKEY = "11".repeat(32);
    process.env.SESSION_SECRET = "s".repeat(48);
    process.env.ADMIN_TOKEN = "a".repeat(24);

    const report = configReadiness();
    const allowlist = report.checks.find((check) => check.id === "allowlist");
    expect(allowlist).toMatchObject({
      ok: true,
      detail: "Open signet mode: any valid signet P2TR vault allowed",
    });
  });

  it("keeps the default readiness allowlist check failing when the list is empty", () => {
    process.env.ALLOWED_VAULT_REFS = "";
    const report = configReadiness();
    const allowlist = report.checks.find((check) => check.id === "allowlist");
    expect(allowlist?.ok).toBe(false);
    expect(allowlist?.detail).toMatch(/ALLOWED_VAULT_REFS is empty/);
  });
});
