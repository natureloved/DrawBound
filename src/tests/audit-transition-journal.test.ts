import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-transition-"));
process.env.DB_BACKEND = "json";

const daemon = vi.hoisted(() => ({
  broadcasts: 0,
  journalSeenAtBroadcast: [] as string[],
  failMode: "none" as "none" | "reject",
}));

vi.mock("@/lib/tachi", () => ({
  isLiveMode: () => true,
  getTachiAdapter: () => ({
    submitCreditTransition: async (input: { positionId: string }) => {
      daemon.broadcasts += 1;
      // The journal must already be durable at broadcast time. Reading it
      // back through the store inside the broadcast is the direct check.
      const { listTransitionJournals } = await import("@/lib/store");
      const journals = await listTransitionJournals();
      daemon.journalSeenAtBroadcast = journals
        .filter((j) => j.positionId === input.positionId)
        .map((j) => j.status);
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (daemon.failMode === "reject") throw new Error("daemon rejected the transaction");
      return {
        transitionRef: "satvm:live:cafe",
        txHash: "cafe".repeat(16),
        confirmed: true,
      };
    },
  }),
}));

import { submitLiveTransition } from "@/app/api/_lib/transition";
import {
  commitTransition,
  connectVault,
  listTransitionJournals,
  prepareTransitionJournal,
  journalIdForFingerprint,
  resetStore,
} from "@/lib/store";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";

const TX_HEX = `02000000000101${"ab".repeat(40)}`;

beforeEach(async () => {
  daemon.broadcasts = 0;
  daemon.journalSeenAtBroadcast = [];
  daemon.failMode = "none";
  await resetStore();
});

describe("live transition journal ordering", () => {
  it("persists the journal before broadcast and clears it on commit", async () => {
    const position = await connectVault("tb1pjournalvault01", 5000);
    const fingerprint = `${position.id}:DRAW:100:0:abcd`;
    const outcome = await submitLiveTransition({
      positionId: position.id,
      action: "DRAW",
      amount: 100,
      nonce: 0,
      fingerprint,
      txHex: TX_HEX,
      vaultRef: position.vaultRef,
      requireTxHexInLiveMode: true,
    });
    expect(outcome.ok).toBe(true);
    expect(daemon.journalSeenAtBroadcast).toEqual(["PREPARED"]);
    if (!outcome.ok) throw new Error("expected success");
    const journals = await listTransitionJournals();
    expect(journals).toHaveLength(1);
    expect(journals[0].status).toBe("BROADCAST");
    const next = { ...position, debtUnits: 100, nonce: 1, state: "ACTIVE" as const };
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: position.id,
      action: "DRAW",
      requestedAmount: 100,
      previousState: position.state,
      result: "ALLOW",
      reason: "test",
      resultingState: "ACTIVE",
      transitionRef: outcome.transition.transitionRef,
      createdAt: new Date().toISOString(),
    });
    await commitTransition(next, receipt, outcome.journalId);
    expect(await listTransitionJournals()).toHaveLength(0);
  });

  it("refuses a second broadcast for an already-journaled fingerprint", async () => {
    const position = await connectVault("tb1pjournalvault02", 5000);
    const fingerprint = `${position.id}:DRAW:100:0:abcd`;
    const first = await submitLiveTransition({
      positionId: position.id,
      action: "DRAW",
      amount: 100,
      nonce: 0,
      fingerprint,
      txHex: TX_HEX,
      vaultRef: position.vaultRef,
      requireTxHexInLiveMode: true,
    });
    expect(first.ok).toBe(true);
    const second = await submitLiveTransition({
      positionId: position.id,
      action: "DRAW",
      amount: 100,
      nonce: 0,
      fingerprint,
      txHex: TX_HEX,
      vaultRef: position.vaultRef,
      requireTxHexInLiveMode: true,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.journaled).toBe(true);
    expect(daemon.broadcasts).toBe(1);
  });

  it("lets exactly one concurrent cross-position use of the same txHex broadcast", async () => {
    const a = await connectVault("tb1pjournalvault03", 5000);
    const b = await connectVault("tb1pjournalvault04", 5000);
    const outcomes = await Promise.all([
      submitLiveTransition({
        positionId: a.id,
        action: "DRAW",
        amount: 100,
        nonce: 0,
        fingerprint: `${a.id}:DRAW:100:0:aaaa`,
        txHex: TX_HEX,
        vaultRef: a.vaultRef,
        requireTxHexInLiveMode: true,
      }),
      submitLiveTransition({
        positionId: b.id,
        action: "DRAW",
        amount: 100,
        nonce: 0,
        fingerprint: `${b.id}:DRAW:100:0:bbbb`,
        txHex: TX_HEX,
        vaultRef: b.vaultRef,
        requireTxHexInLiveMode: true,
      }),
    ]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(daemon.broadcasts).toBe(1);
  });

  it("deletes the journal on definitive rejection so a corrected retry can proceed", async () => {
    const position = await connectVault("tb1pjournalvault05", 5000);
    daemon.failMode = "reject";
    const outcome = await submitLiveTransition({
      positionId: position.id,
      action: "DRAW",
      amount: 100,
      nonce: 0,
      fingerprint: `${position.id}:DRAW:100:0:abcd`,
      txHex: TX_HEX,
      vaultRef: position.vaultRef,
      requireTxHexInLiveMode: true,
    });
    expect(outcome.ok).toBe(false);
    expect(await listTransitionJournals()).toHaveLength(0);
  });

  it("refuses new live transitions while a reconcile-required journal blocks the position", async () => {
    const position = await connectVault("tb1pjournalvault06", 5000);
    const fingerprint = `${position.id}:DRAW:50:0:abcd`;
    await prepareTransitionJournal({
      id: journalIdForFingerprint(fingerprint),
      fingerprint,
      positionId: position.id,
      vaultRef: position.vaultRef,
      action: "DRAW",
      amount: 50,
      nonce: 0,
      status: "RECONCILE_REQUIRED",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const outcome = await submitLiveTransition({
      positionId: position.id,
      action: "REPAY",
      amount: 50,
      nonce: 0,
      fingerprint: `${position.id}:REPAY:50:0:abcd`,
      txHex: TX_HEX,
      vaultRef: position.vaultRef,
      requireTxHexInLiveMode: true,
    });
    expect(outcome.ok).toBe(false);
    expect(daemon.broadcasts).toBe(0);
  });
});
