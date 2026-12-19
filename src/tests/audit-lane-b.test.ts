import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit-b-"));
process.env.LIVE_TACHI_ENABLED = "false";
process.env.PROOF_MODE = "fixture";
process.env.DB_BACKEND = "json";
process.env.ALLOW_INSECURE_RESET = "true";
delete process.env.ADMIN_TOKEN;

import { POST as connectPost } from "@/app/api/wallet/connect/route";
import { GET as positionsGet } from "@/app/api/positions/route";
import { GET as receiptsGet } from "@/app/api/receipts/route";
import { POST as resetPost } from "@/app/api/reset/route";
import { guardRateLimit } from "@/app/api/_lib/http";
import { StorageRepository } from "@/lib/db/storage";
import { SqliteStorageRepository } from "@/lib/db/sqlite";
import { demoPositionId, isDemoVault, KNOWN_DEMO_VAULTS } from "@/lib/demo";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { clearSessions, createSession, getSession, SESSION_HEADER } from "@/lib/auth/sessions";
import { clearRateLimits } from "@/lib/security/rate-limit";
import {
  addReceipt,
  commitTransition,
  connectVault,
  getPosition,
  positionIdForVault,
  savePosition,
  setProof,
  withPositionLock,
} from "@/lib/store";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";
import { fixtureProof } from "@/lib/proofs/fixtures";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";
import { env, validatePolicy } from "@/lib/config/env";

function req(url: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", ...(init.headers ?? {}) };
  if (init.token) headers[SESSION_HEADER] = init.token;
  return new Request(`http://localhost${url}`, {
    method: init.method ?? "POST",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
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
  return { res, json: (await res.json()) as { demo?: boolean; position: { id: string; vaultRef: string } }, kp };
}

beforeEach(() => {
  clearRateLimits();
});

afterEach(() => {
  delete process.env.RATE_LIMIT_MAX;
  delete process.env.TRUSTED_PROXY_HOPS;
  clearRateLimits();
});

describe("corrupt store fails closed", () => {
  it("refuses to wipe a corrupt JSON store and leaves the file untouched", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-corrupt-"));
    const file = path.join(dir, "drawbound.json");
    writeFileSync(file, "{not json, positions with debt were here");
    process.env.DATA_DIR = dir;
    try {
      const repo = new StorageRepository();
      await expect(repo.listPositions()).rejects.toThrow(/Corrupt DrawBound store/);
      expect(readFileSync(file, "utf-8")).toBe("{not json, positions with debt were here");
    } finally {
      process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit-b-"));
    }
  });

  it("refuses to seed over a corrupt JSON store during sqlite migration", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-corrupt-sqlite-"));
    const file = path.join(dir, "drawbound.json");
    writeFileSync(file, JSON.stringify({ positions: "not-an-object" }));
    process.env.DATA_DIR = dir;
    try {
      const repo = new SqliteStorageRepository();
      await expect(repo.listPositions()).rejects.toThrow(/Corrupt DrawBound store/);
      expect(existsSync(file)).toBe(true);
      expect(existsSync(`${file}.imported`)).toBe(false);
    } finally {
      process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit-b-"));
    }
  });

  it("surfaces write errors and rolls back in-memory state", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-writeerr-"));
    process.env.DATA_DIR = dir;
    try {
      const repo = new StorageRepository();
      const seed = await repo.getPosition("pos_demo_01");
      expect(seed).not.toBeNull();
      rmSync(dir, { recursive: true, force: true });
      writeFileSync(dir, "a regular file where the data dir was");
      await expect(repo.savePosition({ ...seed!, debtUnits: 999 })).rejects.toThrow();
      expect(repo.writeError()).not.toBeNull();
      // Rolled back: memory does not claim a write the disk refused.
      expect((await repo.getPosition("pos_demo_01"))?.debtUnits).toBe(0);
      rmSync(dir, { force: true });
    } finally {
      process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit-b-"));
    }
  });
});

describe("atomic seen-tx claim", () => {
  it("lets exactly one of two concurrent cross-position claims win (json)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-claim-"));
    process.env.DATA_DIR = dir;
    try {
      const repo = new StorageRepository();
      const base = { fingerprint: "fp-race", action: "DRAW" as const, amount: 100, nonce: 0, createdAt: new Date().toISOString() };
      const results = await Promise.all([
        repo.claimSeenTx({ ...base, positionId: "pos_a" }),
        repo.claimSeenTx({ ...base, positionId: "pos_b" }),
      ]);
      expect(results.filter((r) => r === null)).toHaveLength(1);
      expect(results.filter((r) => r !== null)).toHaveLength(1);
    } finally {
      process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit-b-"));
    }
  });

  it("lets exactly one of two concurrent cross-position claims win (sqlite)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-claim-sqlite-"));
    process.env.DATA_DIR = dir;
    try {
      const repo = new SqliteStorageRepository();
      const base = { fingerprint: "fp-race", action: "DRAW" as const, amount: 100, nonce: 0, createdAt: new Date().toISOString() };
      const results = await Promise.all([
        repo.claimSeenTx({ ...base, positionId: "pos_a" }),
        repo.claimSeenTx({ ...base, positionId: "pos_b" }),
      ]);
      expect(results.filter((r) => r === null)).toHaveLength(1);
      expect(results.filter((r) => r !== null)).toHaveLength(1);
    } finally {
      process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit-b-"));
    }
  });
});

describe("canonical addresses and demo isolation", () => {
  it("canonicalizes uppercase bech32 everywhere it matters", () => {
    const demo = [...KNOWN_DEMO_VAULTS][0];
    expect(isDemoVault(demo.toUpperCase())).toBe(true);
    expect(demoPositionId(demo.toUpperCase(), "aa".repeat(32))).toBe(demoPositionId(demo, "aa".repeat(32)));
    expect(positionIdForVault("TB1PABCDEF")).toBe(positionIdForVault("tb1pabcdef"));
  });

  it("connects an uppercase demo vault into the per-visitor scope, not a shared position", async () => {
    const demo = [...KNOWN_DEMO_VAULTS][0];
    const first = await connect(demo.toUpperCase());
    expect(first.res.status).toBe(200);
    expect(first.json.demo).toBe(true);
    expect(first.json.position.id).toBe(demoPositionId(demo, first.kp.publicKey));
    expect(first.json.position.vaultRef).toBe(demo);
    const second = await connect(demo.toUpperCase());
    expect(second.json.position.id).not.toBe(first.json.position.id);
  }, 30_000);

  it("applies the debt-restore gate to the uppercase spelling of a vault", async () => {
    const vaultRef = "tb1pauditcanonvault01";
    const first = await connect(vaultRef);
    expect(first.res.status).toBe(200);
    const position = await getPosition(first.json.position.id);
    await savePosition({ ...position!, debtUnits: 50, state: "ACTIVE" });
    const second = await connect(vaultRef.toUpperCase());
    expect(second.res.status).toBe(403);
    expect(JSON.stringify(second.json)).toMatch(/ownership proof/i);
  }, 30_000);
});

describe("connect possession proof", () => {
  it("refuses connect without a possession proof", async () => {
    const kp = generateSessionKeypair();
    const res = await connectPost(
      req("/api/wallet/connect", { body: { vaultRef: "tb1pauditpossess01", sessionPublicKey: kp.publicKey } }),
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/possession proof/i);
  });

  it("refuses a signature by a different key than the registered public key", async () => {
    const victim = generateSessionKeypair();
    const attacker = generateSessionKeypair();
    const vaultRef = "tb1pauditpossess02";
    const possession = issuePossessionChallenge(vaultRef, victim.publicKey);
    const res = await connectPost(
      req("/api/wallet/connect", {
        body: {
          vaultRef,
          sessionPublicKey: victim.publicKey,
          possessionNonce: possession.nonce,
          possessionSignature: signCanonical(possession.challenge, attacker.privateKey),
        },
      }),
    );
    expect(res.status).toBe(403);
  });

  it("burns the possession nonce after one use", async () => {
    const kp = generateSessionKeypair();
    const vaultRef = "tb1pauditpossess03";
    const possession = issuePossessionChallenge(vaultRef, kp.publicKey);
    const body = {
      vaultRef,
      sessionPublicKey: kp.publicKey,
      possessionNonce: possession.nonce,
      possessionSignature: signCanonical(possession.challenge, kp.privateKey),
    };
    expect((await connectPost(req("/api/wallet/connect", { body }))).status).toBe(200);
    expect((await connectPost(req("/api/wallet/connect", { body }))).status).toBe(403);
  }, 30_000);
});

describe("cold-start rehydration keeps demo scoping", () => {
  it("rehydrates into the session demo position id, never the shared vault id", async () => {
    const demo = [...KNOWN_DEMO_VAULTS][0];
    const kp = generateSessionKeypair();
    const positionId = demoPositionId(demo, kp.publicKey);
    expect(await getPosition(positionId)).toBeNull();
    const session = createSession({ vaultRef: demo, positionId, publicKey: kp.publicKey });
    const res = await positionsGet(req("/api/positions", { method: "GET", token: session.token }));
    const json = (await res.json()) as { position: { id: string; demo?: boolean } };
    expect(json.position.id).toBe(positionId);
    expect(json.position.demo).toBe(true);
    expect(json.position.id).not.toBe(positionIdForVault(demo));
  });
});

describe("locked mutations", () => {
  it("setProof waits for the position lock and does not overwrite a commit", async () => {
    const position = await connectVault("tb1pauditlockvault01", 5000);
    const proof = fixtureProof("healthy", { positionId: position.id, collateralRef: position.vaultRef });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const commit = withPositionLock(position.id, async () => {
      await gate;
      const current = await getPosition(position.id);
      const next = { ...current!, debtUnits: 100, nonce: 1, state: "ACTIVE" as const };
      const receipt = createReceipt({
        id: createReceiptId(),
        positionId: position.id,
        action: "DRAW",
        requestedAmount: 100,
        previousState: current!.state,
        result: "ALLOW",
        reason: "test",
        resultingState: "ACTIVE",
        createdAt: new Date().toISOString(),
      });
      await commitTransition(next, receipt);
    });
    const proofWrite = setProof(position.id, proof);
    release();
    await Promise.all([commit, proofWrite]);
    const final = await getPosition(position.id);
    expect(final?.debtUnits).toBe(100);
    expect(final?.nonce).toBe(1);
    expect(final?.latestProof?.digest).toBe(proof.digest);
  });
});

describe("pagination and caps", () => {
  it("paginates receipts with a total and hasMore", async () => {
    const position = await connectVault("tb1pauditpagevault01", 5000);
    const kp = generateSessionKeypair();
    const session = createSession({ vaultRef: position.vaultRef, positionId: position.id, publicKey: kp.publicKey });
    for (let i = 0; i < 5; i += 1) {
      await addReceipt(
        createReceipt({
          id: createReceiptId(),
          positionId: position.id,
          action: "DRAW",
          requestedAmount: i,
          previousState: "COLLATERALIZED",
          result: "DENY",
          reason: `page ${i}`,
          resultingState: "FROZEN",
          createdAt: new Date().toISOString(),
        }),
      );
    }
    const res = await receiptsGet(req("/api/receipts?limit=2&offset=0", { method: "GET", token: session.token }));
    const json = (await res.json()) as { receipts: unknown[]; pagination: { total: number; hasMore: boolean } };
    expect(json.receipts).toHaveLength(2);
    expect(json.pagination.total).toBe(5);
    expect(json.pagination.hasMore).toBe(true);
    const last = await receiptsGet(req("/api/receipts?limit=2&offset=4", { method: "GET", token: session.token }));
    const lastJson = (await last.json()) as { receipts: unknown[]; pagination: { hasMore: boolean } };
    expect(lastJson.receipts).toHaveLength(1);
    expect(lastJson.pagination.hasMore).toBe(false);
  });

  it("prunes demo positions beyond a cap", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-prune-"));
    process.env.DATA_DIR = dir;
    try {
      const repo = new StorageRepository();
      const seed = await repo.getPosition("pos_demo_01");
      for (let i = 0; i < 3; i += 1) {
        await repo.savePosition({ ...seed!, id: `pos_demo_prune${i}`, demo: true });
      }
      const pruned = await repo.pruneDemoPositions(1);
      expect(pruned).toHaveLength(2);
      expect(await repo.countPositions()).toBe(2); // seed + one kept demo
    } finally {
      process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit-b-"));
    }
  });
});

describe("rate limit identity buckets", () => {
  it("exhausting one session bucket does not block another session", () => {
    process.env.RATE_LIMIT_MAX = "2";
    const a = createSession({ vaultRef: "tb1pratea", positionId: "pos_rate_a", publicKey: "aa".repeat(32) });
    const b = createSession({ vaultRef: "tb1prateb", positionId: "pos_rate_b", publicKey: "bb".repeat(32) });
    const requestFor = (token: string) => req("/api/positions", { method: "GET", token });
    expect(guardRateLimit(requestFor(a.token))).toBeNull();
    expect(guardRateLimit(requestFor(a.token))).toBeNull();
    expect(guardRateLimit(requestFor(a.token))?.status).toBe(429);
    expect(guardRateLimit(requestFor(b.token))).toBeNull();
  });

  it("does not mint fresh buckets for rotating fake session tokens", () => {
    process.env.RATE_LIMIT_MAX = "1";
    const requestFor = (token: string) => req("/api/positions", { method: "GET", token });
    expect(guardRateLimit(requestFor("fake-token-one"))).toBeNull();
    expect(guardRateLimit(requestFor("fake-token-two"))?.status).toBe(429);
  });

  it("keys anonymous buckets per client IP behind a trusted proxy", () => {
    process.env.RATE_LIMIT_MAX = "1";
    process.env.TRUSTED_PROXY_HOPS = "1";
    const requestFor = (ip: string) =>
      req("/api/wallet/challenge", { headers: { "x-forwarded-for": ip }, body: {} });
    expect(guardRateLimit(requestFor("203.0.113.1"))).toBeNull();
    expect(guardRateLimit(requestFor("203.0.113.1"))?.status).toBe(429);
    expect(guardRateLimit(requestFor("203.0.113.2"))).toBeNull();
  });
});

describe("durable backend default", () => {
  it("defaults to sqlite for production with declared DATA_DIR, json otherwise", () => {
    const original = { ...process.env };
    try {
      delete process.env.DB_BACKEND;
      (process.env as Record<string,string|undefined>).NODE_ENV = "production";
      process.env.DATA_DIR = "/tmp/drawbound-durable";
      process.env.LIVE_TACHI_ENABLED = "false";
      process.env.PROOF_MODE = "fixture";
      expect(env.storageBackend()).toBe("sqlite");
      (process.env as Record<string,string|undefined>).NODE_ENV = "development";
      delete process.env.DATA_DIR;
      expect(env.storageBackend()).toBe("json");
    } finally {
      process.env = original;
    }
  });

  it("refuses explicit json storage in live mode at boot policy", () => {
    expect(() =>
      validatePolicy({
        ...process.env,
        LIVE_TACHI_ENABLED: "true",
        DB_BACKEND: "json",
      } as NodeJS.ProcessEnv),
    ).toThrow(/DB_BACKEND/);
  });
});

describe("reset revokes sessions by epoch", () => {
  it("refuses pre-reset tokens through the stateless path and persists the epoch", async () => {
    const position = await connectVault("tb1pauditresetvault01", 5000);
    const kp = generateSessionKeypair();
    const session = createSession({ vaultRef: position.vaultRef, positionId: position.id, publicKey: kp.publicKey });
    expect(getSession(session.token)).toBeDefined();
    const res = await resetPost(req("/api/reset", { body: {} }));
    expect(res.status).toBe(200);
    // Even with the in-memory map cleared, the epoch refuses the old token.
    clearSessions();
    expect(getSession(session.token)).toBeUndefined();
    expect(existsSync(path.join(process.env.DATA_DIR!, "session-epoch.json"))).toBe(true);
    const fresh = createSession({ vaultRef: position.vaultRef, positionId: position.id, publicKey: kp.publicKey });
    expect(getSession(fresh.token)).toBeDefined();
  });
});
