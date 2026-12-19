import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

/**
 * Crash recovery for the write-ahead journal: a store file that contains a
 * PREPARED journal entry and no matching commit is exactly the state a crash
 * between broadcast and local commit leaves behind. Loading it must freeze
 * the position and bind the idempotency fingerprint to a reconciliation
 * receipt, never leave the transition free to broadcast again.
 */

function seedStore(dir: string, positionNonce: number) {
  const fingerprint = "pos_crash:DRAW:100:0:abcd";
  const journalId = createHash("sha256").update(fingerprint, "utf8").digest("hex");
  const state = {
    positions: {
      pos_crash: {
        id: "pos_crash",
        vaultRef: "tb1pcrashvault01",
        collateralSats: 5000,
        debtUnits: positionNonce > 0 ? 100 : 0,
        creditLimitUnits: 500,
        minHealthBps: 12500,
        state: "ACTIVE",
        exitStatus: "LOCKED",
        drawCount: positionNonce > 0 ? 1 : 0,
        nonce: positionNonce,
      },
    },
    receipts: [],
    processedDraws: {},
    proofs: {},
    seenTxs: {},
    journal: {
      [journalId]: {
        id: journalId,
        fingerprint,
        positionId: "pos_crash",
        vaultRef: "tb1pcrashvault01",
        action: "DRAW",
        amount: 100,
        nonce: 0,
        txFingerprint: "ff".repeat(32),
        txHash: "cafe".repeat(16),
        status: "BROADCAST",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    },
  };
  writeFileSync(path.join(dir, "drawbound.json"), JSON.stringify(state));
  return { fingerprint, journalId };
}

async function loadStore(dir: string) {
  vi.resetModules();
  process.env.DATA_DIR = dir;
  process.env.DB_BACKEND = "json";
  process.env.LIVE_TACHI_ENABLED = "false";
  process.env.PROOF_MODE = "fixture";
  return import("@/lib/store");
}

describe("write-ahead journal recovery on load", () => {
  it("freezes the position and binds the fingerprint when no commit landed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-crash-"));
    const { fingerprint } = seedStore(dir, 0);
    const store = await loadStore(dir);
    const position = await store.getPosition("pos_crash");
    expect(position?.state).toBe("FROZEN");
    expect(position?.debtUnits).toBe(0);
    const journals = await store.listTransitionJournals();
    expect(journals).toHaveLength(1);
    expect(journals[0].status).toBe("RECONCILE_REQUIRED");
    const processed = await store.getProcessedDraw(fingerprint);
    expect(processed?.result).toBe("DENY");
    expect(processed?.transitionRef).toContain("reconcile");
    const receipts = await store.getReceipts("pos_crash");
    expect(receipts.some((r) => r.transitionRef?.includes("reconcile"))).toBe(true);
    const blocking = await store.blockingJournals("pos_crash");
    expect(blocking).toHaveLength(1);
  });

  it("clears the journal when the commit provably landed before the crash", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drawbound-crash-committed-"));
    seedStore(dir, 1);
    const store = await loadStore(dir);
    const position = await store.getPosition("pos_crash");
    expect(position?.state).toBe("ACTIVE");
    expect(position?.debtUnits).toBe(100);
    expect(await store.listTransitionJournals()).toHaveLength(0);
  });
});
