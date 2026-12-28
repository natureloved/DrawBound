import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Live public Signet showcase reconnect.
 *
 * The /vault page pre-fills TACHI_VAULT_REF and judges connect from fresh
 * browsers. A debt-free showcase position must accept a new session key.
 * Outstanding debt, REQUIRE_OWNERSHIP_PROOF, and every non-showcase vault
 * keep the restore gate. Live Draw still requires a Taurus-signed txHex.
 */

const VAULT = "tb1pyyhphgm9dfq939399r3p6u0y3v44hcu58navckeumrrfrm7afg9sxpyn6k";
const OTHER_VAULT = "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3";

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

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-live-reconnect-"));

import { POST as connectPost } from "@/app/api/wallet/connect/route";
import { POST as drawPost } from "@/app/api/draw/route";
import { GET as healthGet } from "@/app/api/health/route";
import { issuePossessionChallenge, restoreKeyHashFor } from "@/lib/auth/possession";
import { clearSessions, getSession, SESSION_HEADER } from "@/lib/auth/sessions";
import { seedDemoPosition } from "@/lib/db/storage";
import { clearRateLimits } from "@/lib/security/rate-limit";
import { getPosition, listPositions, positionIdForVault, resetStore, savePosition } from "@/lib/store";
import { resetNetworkAttestationCache } from "@/lib/tachi/signet";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";
import { signTransitionRequest } from "@/lib/wallet/transition-builder";

const ENV_KEYS = [
  "LIVE_TACHI_ENABLED",
  "PROOF_MODE",
  "KILL_SWITCH",
  "TACHI_VAULT_REF",
  "ALLOWED_VAULT_REFS",
  "TACHI_NETWORK",
  "HAT_ORACLE_URL",
  "PROOF_RELAY_PUBLIC_KEYS",
  "LIVE_REQUIRE_CHAIN_READ",
  "REQUIRE_OWNERSHIP_PROOF",
  "ALLOW_ANY_SIGNET_VAULT",
] as const;

function jsonRequest(url: string, body: unknown, token?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers[SESSION_HEADER] = token;
  return new Request(`http://localhost${url}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function connect(vaultRef: string, kp = generateSessionKeypair()) {
  const possession = issuePossessionChallenge(vaultRef, kp.publicKey);
  const response = await connectPost(
    jsonRequest("/api/wallet/connect", {
      vaultRef,
      sessionPublicKey: kp.publicKey,
      possessionNonce: possession.nonce,
      possessionSignature: signCanonical(possession.challenge, kp.privateKey),
    }),
  );
  return { response, data: (await response.json()) as Record<string, unknown>, kp };
}

describe("live public Signet vault reconnect", () => {
  beforeEach(async () => {
    process.env.LIVE_TACHI_ENABLED = "true";
    process.env.PROOF_MODE = "live";
    process.env.KILL_SWITCH = "false";
    process.env.TACHI_NETWORK = "signet";
    process.env.TACHI_VAULT_REF = VAULT;
    process.env.ALLOWED_VAULT_REFS = `${VAULT},${OTHER_VAULT}`;
    process.env.LIVE_REQUIRE_CHAIN_READ = "true";
    delete process.env.HAT_ORACLE_URL;
    delete process.env.PROOF_RELAY_PUBLIC_KEYS;
    delete process.env.REQUIRE_OWNERSHIP_PROOF;
    delete process.env.ALLOW_ANY_SIGNET_VAULT;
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

  it("boots live mode without seeding the showcase vault as a demo position", async () => {
    const health = await (await healthGet()).json();
    const seed = seedDemoPosition();
    expect(seed.vaultRef).not.toBe(VAULT);
    expect(await listPositions()).toEqual([]);
    expect(await getPosition(positionIdForVault(VAULT))).toBeNull();
    expect(health.mode).toBe("live");
    expect(health.counts.positions).toBe(0);
  });

  it("lets the first visitor and a second browser connect while the showcase vault has no debt", async () => {
    const first = await connect(VAULT);
    expect(first.response.status).toBe(200);
    expect(first.data.ok).toBe(true);
    // Connecting proves nothing about ownership, so it claims nothing.
    expect((first.data.position as { restoreKeyHash?: string }).restoreKeyHash).toBeUndefined();

    const second = await connect(VAULT);
    expect(second.response.status).toBe(200);
    expect(second.data.restored).toBe(true);
    expect((second.data.position as { id: string }).id).toBe((first.data.position as { id: string }).id);
    expect((second.data.position as { restoreKeyHash?: string }).restoreKeyHash).toBeUndefined();

    const refreshed = await connect(VAULT);
    expect(refreshed.response.status).toBe(200);
  });

  it("keeps an indebted showcase position closed to a stranger, while the pinned restore key still reconnects", async () => {
    const owner = await connect(VAULT);
    expect(owner.response.status).toBe(200);
    const position = await getPosition((owner.data.position as { id: string }).id);
    await savePosition({ ...position!, debtUnits: 50, principalUnits: 50, totalDebtUnits: 50, state: "ACTIVE", restoreKeyHash: restoreKeyHashFor(owner.kp.publicKey) });

    const stranger = await connect(VAULT);
    expect(stranger.response.status).toBe(403);
    expect(JSON.stringify(stranger.data)).toMatch(/pinned restore session key/i);

    const restored = await connect(VAULT, owner.kp);
    expect(restored.response.status).toBe(200);
    expect(restored.data.restored).toBe(true);
    expect((restored.data.position as { debtUnits: number }).debtUnits).toBe(50);
  });

  it("does not let the first visitor squat an unclaimed live vault", async () => {
    const first = await connect(OTHER_VAULT);
    expect(first.response.status).toBe(200);
    const second = await connect(OTHER_VAULT);
    expect(second.response.status).toBe(200);
  });

  it("refuses a stranger on a claimed non-showcase live vault even without debt", async () => {
    const owner = await connect(OTHER_VAULT);
    const position = await getPosition((owner.data.position as { id: string }).id);
    await savePosition({ ...position!, restoreKeyHash: restoreKeyHashFor(owner.kp.publicKey) });
    expect((await connect(OTHER_VAULT)).response.status).toBe(403);
    expect((await connect(OTHER_VAULT, owner.kp)).response.status).toBe(200);
  });

  it("keeps a debt-free showcase vault open after a later visitor connects", async () => {
    const first = await connect(VAULT);
    expect(first.response.status).toBe(200);
    const second = await connect(VAULT);
    expect(second.response.status).toBe(200);
    expect(getSession(first.data.sessionToken as string)).toBeDefined();
  });

  it("still requires a bound ownership proof when REQUIRE_OWNERSHIP_PROOF is enabled", async () => {
    process.env.REQUIRE_OWNERSHIP_PROOF = "true";
    const denied = await connect(VAULT);
    expect(denied.response.status).toBe(403);
    expect(JSON.stringify(denied.data)).toMatch(/REQUIRE_OWNERSHIP_PROOF/);
  });

  it("still requires a real txHex for a live draw after a showcase reconnect", async () => {
    const first = await connect(VAULT);
    expect(first.response.status).toBe(200);
    const second = await connect(VAULT);
    expect(second.response.status).toBe(200);

    const positionId = (second.data.position as { id: string }).id;
    const signature = signTransitionRequest(second.kp.privateKey, {
      positionId,
      vaultRef: VAULT,
      action: "DRAW",
      amount: 10,
      nonce: 0,
    });
    const draw = await drawPost(
      jsonRequest("/api/draw", { amount: 10, nonce: 0, signature }, second.data.sessionToken as string),
    );
    const result = (await draw.json()) as { decision?: string; reason?: string; error?: string; detail?: string };
    expect(result.decision ?? "DENY").not.toBe("ALLOW");
    expect(JSON.stringify(result)).toMatch(/txHex|Live mode requires/i);
  });
});
