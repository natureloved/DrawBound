import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-lane-a-"));
process.env.LIVE_TACHI_ENABLED = "false";
process.env.PROOF_MODE = "fixture";
delete process.env.ADMIN_TOKEN;
delete process.env.HAT_ORACLE_URL;
delete process.env.PROOF_RELAY_PUBLIC_KEYS;

import { POST as connectPost } from "@/app/api/wallet/connect/route";
import { POST as challengePost } from "@/app/api/wallet/challenge/route";
import { POST as drawPost } from "@/app/api/draw/route";
import { POST as repayPost } from "@/app/api/repay/route";
import { POST as proofsPost } from "@/app/api/proofs/route";
import { GET as adminPendingGet } from "@/app/api/admin/pending/route";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { clearSessions, SESSION_HEADER } from "@/lib/auth/sessions";
import { clearRateLimits } from "@/lib/security/rate-limit";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";
import { signTransitionRequest } from "@/lib/wallet/transition-builder";
import { configReadiness } from "@/lib/tachi/readiness";
import { validatePolicy } from "@/lib/config/env";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";
import { verifyReceipt } from "@/lib/receipts/verify";
import { deleteTransitionJournal, journalIdForFingerprint, prepareTransitionJournal } from "@/lib/store";

const ENV_KEYS = [
  "LIVE_TACHI_ENABLED", "PROOF_MODE", "KILL_SWITCH", "TACHI_VAULT_REF", "ALLOWED_VAULT_REFS",
  "HAT_ORACLE_URL", "HAT_ORACLE_AUTH_TOKEN", "PROOF_RELAY_PUBLIC_KEYS", "LENDER_XONLY_PUBKEY",
  "ADMIN_TOKEN", "SESSION_SECRET", "REQUIRE_OWNERSHIP_PROOF",
] as const;
const savedEnv = new Map<string, string | undefined>();

function req(url: string, init: { method?: string; token?: string; admin?: string; body?: unknown } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.token) headers[SESSION_HEADER] = init.token;
  if (init.admin) headers["x-admin-token"] = init.admin;
  return new Request(`http://localhost${url}`, {
    method: init.method ?? "POST",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

async function connect(vaultRef: string, kp = generateSessionKeypair()) {
  const possession = issuePossessionChallenge(vaultRef, kp.publicKey);
  const res = await connectPost(req("/api/wallet/connect", {
    body: {
      vaultRef,
      sessionPublicKey: kp.publicKey,
      possessionNonce: possession.nonce,
      possessionSignature: signCanonical(possession.challenge, kp.privateKey),
    },
  }));
  return { res, json: await res.json(), kp };
}

function signed(kp: { privateKey: string }, positionId: string, vaultRef: string, action: "DRAW" | "REPAY", amount: number, nonce: number) {
  return { amount, nonce, signature: signTransitionRequest(kp.privateKey, { positionId, vaultRef, action, amount, nonce }) };
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  clearSessions();
  clearRateLimits();
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearSessions();
  clearRateLimits();
});

describe("N1 owner restore via pinned session key", () => {
  it("owner reconnects and repays after reload; stranger stays 403", async () => {
    const vault = "tb1planeaownervault01";
    const first = await connect(vault);
    expect(first.res.status).toBe(200);
    const positionId = first.json.position.id as string;
    expect(first.json.position.restoreKeyHash).toMatch(/^[0-9a-f]{64}$/);

    const draw = await drawPost(req("/api/draw", {
      token: first.json.sessionToken,
      body: signed(first.kp, positionId, vault, "DRAW", 100, 0),
    }));
    expect((await draw.json()).decision).toBe("ALLOW");

    // Reload: same browser key (tab-scoped restore), fresh possession proof, no admin/ownership.
    const restored = await connect(vault, first.kp);
    expect(restored.res.status).toBe(200);
    expect(restored.json.restored).toBe(true);
    expect(restored.json.position.debtUnits).toBe(100);

    const stranger = await connect(vault);
    expect(stranger.res.status).toBe(403);

    const repay = await repayPost(req("/api/repay", {
      token: restored.json.sessionToken,
      body: signed(first.kp, positionId, vault, "REPAY", 100, 1),
    }));
    const repayJson = await repay.json();
    expect(repayJson.decision).toBe("ALLOW");
    expect(repayJson.position.debtUnits).toBe(0);
  });
});

describe("N4 mixed-case bech32", () => {
  it("rejects mixed-case vault refs at challenge and connect", async () => {
    const mixed = "tb1pLaneAMixedCaseVault";
    const challenge = await challengePost(req("/api/wallet/challenge", { body: { vaultRef: mixed } }));
    expect(challenge.status).toBe(400);
    const res = await connect(mixed);
    expect(res.res.status).toBe(400);
    expect(res.json.detail).toMatch(/mixed-case/i);
  });
});

describe("P1-5 modeled collateral labeling", () => {
  it("labels substituted collateral modeled, never live-chain-read", async () => {
    const { res, json } = await connect("tb1planeamodelvault01");
    expect(res.status).toBe(200);
    expect(json.collateralBasis).toBe("modeled");
    expect(json.proofBasis).toBe("modeled-collateral");
    expect(json.position.collateralBasis).toBe("modeled");
    expect(json.position.collateralSats).toBe(5000);
  });
});

describe("repay zero and fixture proof kinds", () => {
  it("rejects repay 0 without advancing the nonce", async () => {
    const vault = "tb1planearepayvault01";
    const first = await connect(vault);
    const positionId = first.json.position.id as string;
    await drawPost(req("/api/draw", { token: first.json.sessionToken, body: signed(first.kp, positionId, vault, "DRAW", 100, 0) }));
    const zero = await repayPost(req("/api/repay", { token: first.json.sessionToken, body: signed(first.kp, positionId, vault, "REPAY", 0, 1) }));
    expect(zero.status).toBe(400);
    const repay = await repayPost(req("/api/repay", { token: first.json.sessionToken, body: signed(first.kp, positionId, vault, "REPAY", 10, 1) }));
    expect((await repay.json()).decision).toBe("ALLOW");
  });

  it("rejects fixture proof kinds and unsigned supplied proofs; refresh derives", async () => {
    const first = await connect("tb1planeaproofvault01");
    const token = first.json.sessionToken as string;
    const kind = await proofsPost(req("/api/proofs", { token, body: { kind: "unhealthy" } }));
    expect(kind.status).toBe(400);
    const supplied = await proofsPost(req("/api/proofs", { token, body: { proof: { healthBps: 65000 } } }));
    expect(supplied.status).toBe(400);
    const refresh = await proofsPost(req("/api/proofs", { token, body: {} }));
    expect(refresh.status).toBe(200);
    const json = await refresh.json();
    expect(json.proof.source).toBe("derived");
    expect(json.basis).toBe("modeled-collateral");
  });
});

describe("N3 readiness honesty", () => {
  it("strict relay keys without an oracle are blocking", () => {
    process.env.PROOF_RELAY_PUBLIC_KEYS = "11".repeat(32);
    delete process.env.HAT_ORACLE_URL;
    const report = configReadiness();
    const anchor = report.checks.find((c) => c.id === "proof-anchor");
    expect(anchor).toMatchObject({ ok: false, blocking: true });
    expect(report.executionReady).toBe(false);
    expect(report.blocking.join(" ")).toMatch(/strict proofs reject/i);
  });

  it("live without lender key is blocking-for-repay; secrets/ownership reported", () => {
    process.env.LIVE_TACHI_ENABLED = "true";
    process.env.HAT_ORACLE_URL = "http://127.0.0.1:3109";
    process.env.HAT_ORACLE_AUTH_TOKEN = "t".repeat(48);
    process.env.PROOF_RELAY_PUBLIC_KEYS = "11".repeat(32);
    delete process.env.LENDER_XONLY_PUBKEY;
    delete process.env.SESSION_SECRET;
    delete process.env.ADMIN_TOKEN;
    const report = configReadiness();
    expect(report.repayBlockedBy.join(" ")).toMatch(/LENDER_XONLY_PUBKEY/);
    expect(report.checks.find((c) => c.id === "secrets")?.ok).toBe(false);
    expect(report.checks.find((c) => c.id === "ownership")?.ok).toBe(false);
    expect(report.executionReady).toBe(false);
  });

  it("live boot policy requires oracle URL+token+relay keys together", () => {
    const vault = "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3";
    const base = {
      LIVE_TACHI_ENABLED: "true", DB_BACKEND: "sqlite", TACHI_NETWORK: "signet",
      TACHI_VAULT_REF: vault, ALLOWED_VAULT_REFS: vault,
    } as unknown as NodeJS.ProcessEnv;
    expect(() => validatePolicy({ ...base, PROOF_RELAY_PUBLIC_KEYS: "11".repeat(32) })).toThrow(/HAT_ORACLE_URL/);
    expect(() => validatePolicy({
      ...base, HAT_ORACLE_URL: "http://127.0.0.1:3109", HAT_ORACLE_AUTH_TOKEN: "t".repeat(48),
    })).toThrow(/PROOF_RELAY_PUBLIC_KEYS/);
    expect(() => validatePolicy({
      ...base, HAT_ORACLE_URL: "http://127.0.0.1:3109", HAT_ORACLE_AUTH_TOKEN: "t".repeat(48),
      PROOF_RELAY_PUBLIC_KEYS: "11".repeat(32),
    })).not.toThrow();
  });
});

describe("receipt MAC integrity", () => {
  it("signs with SESSION_SECRET and fails closed on tamper/strip", () => {
    process.env.SESSION_SECRET = "s".repeat(48);
    const receipt = createReceipt({
      id: createReceiptId(), positionId: "pos_x", action: "DRAW", requestedAmount: 10,
      previousState: "COLLATERALIZED", result: "ALLOW", reason: "ok",
      resultingState: "ACTIVE", createdAt: new Date().toISOString(),
    });
    expect(receipt.receiptMacAlg).toBe("HMAC-SHA256");
    expect(verifyReceipt(receipt)).toBe(true);
    expect(verifyReceipt({ ...receipt, reason: "tampered" })).toBe(false);
    const { receiptMac: _mac, receiptMacAlg: _alg, ...stripped } = receipt;
    expect(verifyReceipt(stripped as typeof receipt)).toBe(false);
    delete process.env.SESSION_SECRET;
    expect(verifyReceipt(receipt)).toBe(false);
  });
});

describe("admin pending view", () => {
  it("requires admin token and lists journals", async () => {
    process.env.ADMIN_TOKEN = "a".repeat(48);
    const denied = await adminPendingGet(req("/api/admin/pending", { method: "GET" }));
    expect(denied.status).toBe(403);
    const fingerprint = `lane-a-test-${Date.now()}`;
    const entry = {
      id: journalIdForFingerprint(fingerprint), fingerprint, positionId: "pos_lane_a",
      vaultRef: "tb1planeaownervault01", action: "DRAW" as const, amount: 10, nonce: 0,
      status: "RECONCILE_REQUIRED" as const,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    await prepareTransitionJournal(entry);
    try {
      const res = await adminPendingGet(req("/api/admin/pending", { method: "GET", admin: "a".repeat(48) }));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.journals.some((j: { id: string }) => j.id === entry.id)).toBe(true);
      expect(json.counts.journals).toBeGreaterThanOrEqual(1);
    } finally {
      await deleteTransitionJournal(entry.id);
    }
  });
});

describe("oracle packaging", () => {
  it("production image builds and ships the compiled oracle (no tsx)", () => {
    const dockerfile = readFileSync(path.join(process.cwd(), "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/pnpm build:oracle/);
    expect(dockerfile).toMatch(/dist-oracle/);
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.scripts["build:oracle"]).toMatch(/tsconfig\.oracle\.json/);
    expect(pkg.dependencies.tsx).toBeUndefined();
  });
});
