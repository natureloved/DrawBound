import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-lane-b-"));
process.env.DB_BACKEND = "json";
process.env.LIVE_TACHI_ENABLED = "false";
process.env.PROOF_MODE = "fixture";
delete process.env.HAT_ORACLE_URL;
delete process.env.PROOF_RELAY_PUBLIC_KEYS;

import { POST as connectPost } from "@/app/api/wallet/connect/route";
import { POST as challengePost } from "@/app/api/wallet/challenge/route";
import { POST as drawPost } from "@/app/api/draw/route";
import { POST as positionsPost } from "@/app/api/positions/route";
import { GET as adminPendingGet, POST as adminPendingPost } from "@/app/api/admin/pending/route";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { clearSessions, SESSION_HEADER } from "@/lib/auth/sessions";
import { clearRateLimits } from "@/lib/security/rate-limit";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";
import { buildSignedHealthAttestation } from "@/lib/proofs/oracle-service";
import { fetchLiveLoanHealthProof } from "@/lib/proofs/oracle-client";
import { verifyNormalizedProof } from "@/lib/proofs/verify";
import {
  MAX_JOURNAL_ENTRIES,
  MAX_POSITIONS,
  PositionCapacityError,
  StorageRepository,
  pruneReceipts,
  type DatabaseState,
} from "@/lib/db/storage";
import {
  getPosition,
  getReceipts,
  getTransitionJournal,
  journalIdForFingerprint,
  prepareTransitionJournal,
  savePosition,
  updateTransitionJournal,
} from "@/lib/store";
import type { CreditPosition, DecisionReceipt } from "@/lib/domain/types";

const ADMIN = "lane-b-admin-token-0123456789abcdef";

function req(
  url: string,
  init: { method?: string; token?: string; admin?: string; body?: unknown; rawBody?: string } = {},
): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.token) headers[SESSION_HEADER] = init.token;
  if (init.admin) headers["x-admin-token"] = init.admin;
  return new Request(`http://localhost${url}`, {
    method: init.method ?? "POST",
    headers,
    body: init.rawBody ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
  });
}

async function connect(vaultRef: string, kp = generateSessionKeypair()) {
  const possession = issuePossessionChallenge(vaultRef, kp.publicKey);
  const res = await connectPost(
    req("/api/wallet/connect", {
      body: {
        vaultRef,
        sessionPublicKey: kp.publicKey,
        possessionNonce: possession.nonce,
        possessionSignature: signCanonical(possession.challenge, kp.privateKey),
      },
    }),
  );
  return { res, json: await res.json(), kp };
}

beforeEach(() => {
  clearSessions();
  clearRateLimits();
  process.env.ADMIN_TOKEN = ADMIN;
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.HAT_ORACLE_URL;
  delete process.env.HAT_ORACLE_AUTH_TOKEN;
  clearSessions();
  clearRateLimits();
});

describe("deployment templates ship safe defaults", () => {
  it("docker-compose has no default secrets and binds loopback only", () => {
    const compose = readFileSync(path.join(process.cwd(), "docker-compose.yml"), "utf8");
    for (const key of ["SESSION_SECRET", "ADMIN_TOKEN", "HAT_ORACLE_AUTH_TOKEN", "ORACLE_PRIVATE_KEY"]) {
      expect(compose).toMatch(new RegExp(`${key}: \\$\\{${key}:\\?`));
    }
    // No secret may carry an empty/default fallback (public keys may).
    expect(compose).not.toMatch(/\$\{(SESSION_SECRET|ADMIN_TOKEN|HAT_ORACLE_AUTH_TOKEN|ORACLE_PRIVATE_KEY):-/);
    expect(compose).toContain('"127.0.0.1:3000:3000"');
  });

  it("render.yaml ships fixture mode with the kill switch on (ephemeral disk)", () => {
    const render = readFileSync(path.join(process.cwd(), "render.yaml"), "utf8");
    expect(render).toMatch(/APP_MODE\n\s+value: fixture/);
    expect(render).toMatch(/PROOF_MODE\n\s+value: fixture/);
    expect(render).toMatch(/LIVE_TACHI_ENABLED\n\s+value: "false"/);
    expect(render).toMatch(/KILL_SWITCH\n\s+value: "true"/);
    expect(render).not.toMatch(/value: live/);
  });
});

describe("debt-free non-demo position takeover", () => {
  it("stranger cannot connect to an existing debt-free position; owner restore key can", async () => {
    const vault = "tb1planebdebtfreevault01";
    const first = await connect(vault);
    expect(first.res.status).toBe(200);
    expect(first.json.position.debtUnits).toBe(0);

    const stranger = await connect(vault);
    expect(stranger.res.status).toBe(403);

    const ownerAgain = await connect(vault, first.kp);
    expect(ownerAgain.res.status).toBe(200);
    expect(ownerAgain.json.position.id).toBe(first.json.position.id);
  });
});

describe("oracle debt is caller-asserted and bound", () => {
  it("labels debtBasis, binds debt into the digest, and rejects mismatched debt", async () => {
    const signed = buildSignedHealthAttestation(
      { vaultRef: "tb1pvault", positionId: "pos_1", network: "signet", debtUnits: 100, collateralSats: 5000 },
      { privateKeyHex: "11".repeat(32) },
    );
    expect(signed.debtUnits).toBe(100);
    expect(signed.debtBasis).toBe("caller-asserted");
    expect(verifyNormalizedProof(signed)).toBe(true);
    // Relabeling or lowering the asserted debt breaks the signed digest.
    expect(verifyNormalizedProof({ ...signed, debtUnits: 0 })).toBe(false);
    expect(verifyNormalizedProof({ ...signed, debtBasis: "position-record" })).toBe(false);

    process.env.HAT_ORACLE_URL = "http://127.0.0.1:3109";
    process.env.HAT_ORACLE_AUTH_TOKEN = "oracle-token-0123456789abcdef0123456789";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(signed), { status: 200 })),
    );
    // Asked about debt 0, oracle answered for debt 100: refused.
    await expect(
      fetchLiveLoanHealthProof({ vaultRef: "tb1pvault", positionId: "pos_1", network: "signet", debtUnits: 0 }),
    ).rejects.toThrow(/refusing to self-attest/);
    const proof = await fetchLiveLoanHealthProof({
      vaultRef: "tb1pvault",
      positionId: "pos_1",
      network: "signet",
      debtUnits: 100,
    });
    expect(proof.debtBasis).toBe("caller-asserted");
  });
});

describe("POST /api/positions is an admin seed path with bounded owner", () => {
  it("refuses session-only callers and unbounded owner strings", async () => {
    const anon = await positionsPost(req("/api/positions", { body: { owner: "seed1", collateralSats: 5000 } }));
    expect(anon.status).toBe(403);

    const longOwner = await positionsPost(
      req("/api/positions", { admin: ADMIN, body: { owner: "a".repeat(65), collateralSats: 5000 } }),
    );
    expect(longOwner.status).toBe(400);

    const badOwner = await positionsPost(
      req("/api/positions", { admin: ADMIN, body: { owner: "bad owner!", collateralSats: 5000 } }),
    );
    expect(badOwner.status).toBe(400);

    const ok = await positionsPost(
      req("/api/positions", { admin: ADMIN, body: { owner: "seed-lane-b", collateralSats: 5000 } }),
    );
    expect(ok.status).toBe(200);
  });
});

describe("request body and txHex bounds", () => {
  it("refuses oversized bodies with 413 before parsing", async () => {
    const res = await challengePost(
      req("/api/wallet/challenge", { rawBody: JSON.stringify({ vaultRef: "tb1p" + "a".repeat(300_000) }) }),
    );
    expect(res.status).toBe(413);
  });

  it("refuses non-hex and oversized txHex with 400 before auth", async () => {
    const nonHex = await drawPost(req("/api/draw", { body: { amount: 1, nonce: 0, txHex: "zzzz" } }));
    expect(nonHex.status).toBe(400);
    const oversized = await drawPost(
      req("/api/draw", { body: { amount: 1, nonce: 0, txHex: "ab".repeat(40_000) } }),
    );
    expect(oversized.status).toBe(400);
  });
});

describe("storage caps", () => {
  it("prunes oldest DENY receipts, preserving ALLOW and pending/reconcile", () => {
    const receipt = (id: string, result: "ALLOW" | "DENY", transitionRef?: string): DecisionReceipt =>
      ({
        id,
        positionId: "pos_x",
        action: "DRAW",
        requestedAmount: 1,
        previousState: "ACTIVE",
        result,
        reason: "test",
        resultingState: "ACTIVE",
        transitionRef,
        createdAt: new Date().toISOString(),
        receiptDigest: "00",
      }) as DecisionReceipt;
    const state = {
      receipts: [
        receipt("deny-old", "DENY"),
        receipt("allow-old", "ALLOW"),
        receipt("pending-old", "DENY", "satvm:live:pending:abc"),
        receipt("deny-mid", "DENY"),
        receipt("deny-new", "DENY"),
      ],
    } as unknown as DatabaseState;
    pruneReceipts(state, "deny-new", 3);
    expect(state.receipts.map((r) => r.id)).toEqual(["allow-old", "pending-old", "deny-new"]);
  });

  it("journal preparation fails closed at capacity", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-journal-cap-"));
    const journal: Record<string, unknown> = {};
    for (let i = 0; i < MAX_JOURNAL_ENTRIES; i += 1) {
      journal[`j${i}`] = {
        id: `j${i}`,
        fingerprint: `fp${i}`,
        positionId: "pos_x",
        vaultRef: "tb1px",
        action: "DRAW",
        amount: 1,
        nonce: 0,
        status: "RECONCILE_REQUIRED",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    }
    writeFileSync(
      path.join(dir, "drawbound.json"),
      JSON.stringify({ positions: {}, receipts: [], processedDraws: {}, proofs: {}, seenTxs: {}, journal }),
    );
    const previous = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
    try {
      const repo = new StorageRepository();
      await expect(
        repo.prepareJournal({
          id: "j-new",
          fingerprint: "fp-new",
          positionId: "pos_x",
          vaultRef: "tb1px",
          action: "DRAW",
          amount: 1,
          nonce: 0,
          status: "PREPARED",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      ).rejects.toThrow(/journal capacity/i);
    } finally {
      process.env.DATA_DIR = previous;
    }
  });

  it("savePosition enforces the position cap for new positions only", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-position-cap-"));
    const positions: Record<string, unknown> = {};
    for (let i = 0; i < MAX_POSITIONS; i += 1) {
      positions[`pos_${i}`] = { id: `pos_${i}`, vaultRef: `tb1pvault${i}` };
    }
    writeFileSync(
      path.join(dir, "drawbound.json"),
      JSON.stringify({ positions, receipts: [], processedDraws: {}, proofs: {}, seenTxs: {}, journal: {} }),
    );
    const previous = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
    try {
      const repo = new StorageRepository();
      const base = { vaultRef: "tb1pnewvault", collateralSats: 5000 } as unknown as CreditPosition;
      await expect(repo.savePosition({ ...base, id: "pos_new" })).rejects.toBeInstanceOf(PositionCapacityError);
      await expect(repo.savePosition({ ...base, id: "pos_0" })).resolves.toBeTruthy();
    } finally {
      process.env.DATA_DIR = previous;
    }
  });
});

describe("admin reconcile resolution", () => {
  async function frozenJournal(positionId: string, vaultRef: string, amount: number) {
    await savePosition({
      id: positionId,
      vaultRef,
      collateralSats: 5000,
      debtUnits: 0,
      principalUnits: 0,
      accruedInterestUnits: 0,
      totalDebtUnits: 0,
      issuedCreditUnits: 0,
      creditUnit: "dbSTRC",
      creditLimitUnits: 500,
      minHealthBps: 12500,
      state: "FROZEN",
      exitStatus: "LOCKED",
      drawCount: 0,
      nonce: 0,
      collateralBasis: "modeled",
    });
    const fingerprint = `${positionId}:DRAW:${amount}:0:abcd`;
    const entry = {
      id: journalIdForFingerprint(fingerprint),
      fingerprint,
      positionId,
      vaultRef,
      action: "DRAW" as const,
      amount,
      nonce: 0,
      status: "PREPARED" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await prepareTransitionJournal(entry);
    await updateTransitionJournal({ ...entry, status: "RECONCILE_REQUIRED" });
    return entry;
  }

  it("failed resolution clears journal and unfreezes; committed applies the draw", async () => {
    const failedEntry = await frozenJournal("pos_lane_b_failed", "tb1planebfailedvault01", 40);
    const failedRes = await adminPendingPost(
      req("/api/admin/pending", { admin: ADMIN, body: { journalId: failedEntry.id, resolution: "failed" } }),
    );
    expect(failedRes.status).toBe(200);
    const failedJson = await failedRes.json();
    expect(failedJson.position.state).toBe("COLLATERALIZED");
    expect(failedJson.receipt.transitionRef).toContain("reconcile-resolved-failed");
    expect(await getTransitionJournal(failedEntry.id)).toBeNull();
    expect((await getPosition("pos_lane_b_failed"))?.debtUnits).toBe(0);

    const committedEntry = await frozenJournal("pos_lane_b_committed", "tb1planebcommittedvault01", 50);
    const noHash = await adminPendingPost(
      req("/api/admin/pending", { admin: ADMIN, body: { journalId: committedEntry.id, resolution: "committed" } }),
    );
    expect(noHash.status).toBe(400);

    const committedRes = await adminPendingPost(
      req("/api/admin/pending", {
        admin: ADMIN,
        body: { journalId: committedEntry.id, resolution: "committed", txHash: "cd".repeat(32) },
      }),
    );
    expect(committedRes.status).toBe(200);
    const committedJson = await committedRes.json();
    expect(committedJson.position.debtUnits).toBe(50);
    expect(committedJson.position.nonce).toBe(1);
    expect(committedJson.position.state).toBe("ACTIVE");
    expect(await getTransitionJournal(committedEntry.id)).toBeNull();
    const receipts = await getReceipts("pos_lane_b_committed");
    expect(receipts.some((r) => r.result === "ALLOW" && r.transitionRef?.includes("cd".repeat(32)))).toBe(true);

    // Resolving again is refused; admin gate holds.
    const again = await adminPendingPost(
      req("/api/admin/pending", { admin: ADMIN, body: { journalId: committedEntry.id, resolution: "failed" } }),
    );
    expect(again.status).toBe(400);
    const noAdmin = await adminPendingGet(req("/api/admin/pending", { method: "GET" }));
    expect(noAdmin.status).toBe(403);
    const pending = await adminPendingGet(req("/api/admin/pending?limit=5", { method: "GET", admin: ADMIN }));
    expect(pending.status).toBe(200);
    const pendingJson = await pending.json();
    expect(pendingJson.counts.journals).toBeGreaterThanOrEqual(0);
    expect(pendingJson.journals.length).toBeLessThanOrEqual(5);
  });
});
