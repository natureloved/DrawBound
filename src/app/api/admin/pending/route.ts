import { NextResponse } from "next/server";
import {
  addReceipt,
  commitTransition,
  countFrozenPositions,
  countPendingReceipts,
  countTransitionJournals,
  deleteTransitionJournal,
  forgetProcessedDraw,
  getPendingReceipts,
  getPosition,
  getReceipts,
  getTransitionJournal,
  listFrozenPositions,
  listTransitionJournals,
  rememberProcessedDraw,
  rememberSeenTx,
  savePosition,
  withPositionLock,
} from "@/lib/store";
import { configReadiness } from "@/lib/tachi/readiness";
import {
  badRequest,
  guardRateLimit,
  hasAdminToken,
  forbidden,
  parsePageParams,
  readJsonBody,
  withStorageErrorHandling,
} from "@/app/api/_lib/http";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";
import { applyDrawIssuance, applyRepayment, isValidLoanTerms } from "@/lib/domain/credit";
import { assertPositionInvariants } from "@/lib/domain/invariants";
import { deriveHealthProof } from "@/lib/proofs/derive";
import { protocolNow } from "@/lib/domain/clock";
import type { CreditPosition, TransitionJournalEntry } from "@/lib/domain/types";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/pending, operator view of everything awaiting
 * reconciliation: write-ahead transition journals (PREPARED / BROADCAST /
 * PENDING / RECONCILE_REQUIRED), receipts carrying a pending transition
 * ref, and frozen positions. Admin token required (x-admin-token); there
 * is no insecure-reset fallback for this read. All three lists are paged
 * in storage (limit/offset), never loaded whole and sliced.
 *
 * POST /api/admin/pending, operator resolution for a RECONCILE_REQUIRED
 * journal entry, the exit that previously required DB surgery or a full
 * reset. Body: { journalId, resolution: "committed" | "failed", txHash? }
 * - "failed": the broadcast definitively never landed. The journal and the
 *   idempotency fingerprint are cleared and the position is unfrozen, so a
 *   fresh signed retry may proceed. The seen-tx claim is kept: those exact
 *   bytes still cannot be repurposed for a different transition.
 * - "committed": the broadcast landed (txHash required, 64 hex). The
 *   journaled transition is applied to the ledger exactly as the route
 *   reconcile paths apply it (draw uses the journaled loan terms), the
 *   nonce advances once, and the fingerprint is bound to the ALLOW receipt.
 * Either way a receipt records the operator decision. Resolution refuses
 * when the position nonce has already moved past the journal: that state
 * needs manual review, not a blind apply.
 */
async function getHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;
  if (!hasAdminToken(request)) {
    return forbidden("Valid x-admin-token required");
  }
  const page = parsePageParams(new URL(request.url));
  const [journals, pendingReceipts, frozen, journalCount, pendingCount, frozenCount] = await Promise.all([
    listTransitionJournals(page),
    getPendingReceipts(page),
    listFrozenPositions(page),
    countTransitionJournals(),
    countPendingReceipts(),
    countFrozenPositions(),
  ]);
  const frozenPositions = frozen.map((p) => ({
    id: p.id,
    vaultRef: p.vaultRef,
    debtUnits: p.debtUnits,
    nonce: p.nonce,
    state: p.state,
  }));
  const readiness = configReadiness();
  return NextResponse.json(
    {
      journals,
      pendingReceipts,
      frozenPositions,
      counts: {
        journals: journalCount,
        pendingReceipts: pendingCount,
        frozenPositions: frozenCount,
      },
      pagination: { ...page },
      readiness: {
        mode: readiness.mode,
        executionReady: readiness.executionReady,
        blockedBy: readiness.blocking,
        repayBlockedBy: readiness.repayBlockedBy,
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}

function applyCommitted(entry: TransitionJournalEntry, current: CreditPosition): CreditPosition {
  if (entry.action === "DRAW") {
    if (entry.loanTerms !== undefined && !isValidLoanTerms(entry.loanTerms)) {
      throw new Error("journaled loan terms are malformed; refusing to apply");
    }
    const issued = applyDrawIssuance(current, entry.amount, protocolNow(), entry.loanTerms ?? current.loanTerms);
    const next: CreditPosition = {
      ...issued,
      state: "ACTIVE",
      exitStatus: "LOCKED",
      drawCount: current.drawCount + 1,
      nonce: current.nonce + 1,
    };
    next.latestProof = deriveHealthProof(next);
    return next;
  }
  if (entry.action === "REPAY") {
    const applied = applyRepayment(current, entry.amount, protocolNow());
    const next: CreditPosition = { ...applied.position, nonce: current.nonce + 1 };
    next.latestProof = deriveHealthProof(next);
    return next;
  }
  // UNLOCK
  if ((current.totalDebtUnits ?? current.debtUnits) !== 0) {
    throw new Error("unlock journal cannot be applied while debt is nonzero");
  }
  return { ...current, state: "EXITED", exitStatus: "EXITED", nonce: current.nonce + 1 };
}

async function postHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;
  if (!hasAdminToken(request)) {
    return forbidden("Valid x-admin-token required");
  }
  const body = await readJsonBody(request);
  const journalId = typeof body.journalId === "string" ? body.journalId.trim() : "";
  const resolution = body.resolution;
  const txHashRaw = typeof body.txHash === "string" ? body.txHash.trim().toLowerCase().replace(/^0x/, "") : "";
  if (!journalId || journalId.length > 128) return badRequest("journalId is required");
  if (resolution !== "committed" && resolution !== "failed") {
    return badRequest('resolution must be "committed" or "failed"');
  }
  if (resolution === "committed" && !/^[0-9a-f]{64}$/.test(txHashRaw)) {
    return badRequest("committed resolution requires txHash (64 hex chars)");
  }

  const entry = await getTransitionJournal(journalId);
  if (!entry) return badRequest("Unknown journal entry");
  if (entry.status !== "RECONCILE_REQUIRED") {
    return badRequest(`Journal entry is ${entry.status}, not RECONCILE_REQUIRED; only reconcile-required entries resolve here`);
  }

  return withPositionLock(entry.positionId, async () => {
    // Re-read inside the lock: a concurrent resolution or commit must win once.
    const currentEntry = await getTransitionJournal(journalId);
    if (!currentEntry || currentEntry.status !== "RECONCILE_REQUIRED") {
      return badRequest("Journal entry was already resolved");
    }
    const position = await getPosition(entry.positionId);
    if (!position) return badRequest("Journal position no longer exists");
    if (position.nonce !== entry.nonce) {
      return NextResponse.json(
        {
          error: "Position has moved",
          detail:
            "The position nonce no longer matches the journal nonce; review manually instead of applying or clearing blind",
        },
        { status: 409 },
      );
    }

    if (resolution === "failed") {
      // Restore the pre-freeze state recorded on the reconciliation receipt
      // when there is one; otherwise derive it from the debt on record.
      const receipts = await getReceipts(position.id, { limit: 500 });
      const reconcileReceipt = receipts.find((r) => r.transitionRef?.startsWith("satvm:live:reconcile:"));
      const restoredState =
        position.state !== "FROZEN"
          ? position.state
          : reconcileReceipt && reconcileReceipt.previousState !== "FROZEN"
            ? reconcileReceipt.previousState
            : (position.totalDebtUnits ?? position.debtUnits) > 0
              ? "ACTIVE"
              : "COLLATERALIZED";
      const next: CreditPosition = { ...position, state: restoredState };
      const receipt = createReceipt({
        id: createReceiptId(),
        positionId: position.id,
        action: entry.action,
        requestedAmount: entry.amount,
        previousState: position.state,
        result: "DENY",
        reason:
          "Operator resolved the reconcile-required journal as failed: the broadcast definitively never landed, " +
          "so the journal and idempotency fingerprint were cleared and the position unfrozen for a fresh signed retry",
        resultingState: next.state,
        transitionRef: `satvm:live:reconcile-resolved-failed:${entry.id}`,
        createdAt: new Date().toISOString(),
      });
      await savePosition(next);
      await addReceipt(receipt);
      await forgetProcessedDraw(entry.fingerprint);
      await deleteTransitionJournal(entry.id);
      return NextResponse.json({ ok: true, resolution, receipt, position: next });
    }

    let next: CreditPosition;
    try {
      next = applyCommitted(entry, position);
      assertPositionInvariants(next);
    } catch (error) {
      return NextResponse.json(
        {
          error: "Cannot apply committed transition",
          detail: error instanceof Error ? error.message : "invariant failure",
        },
        { status: 409 },
      );
    }
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: position.id,
      action: entry.action,
      requestedAmount: entry.amount,
      previousState: position.state,
      result: "ALLOW",
      reason: `Operator resolved the reconcile-required journal as committed on chain (${txHashRaw.slice(0, 8)}...); the journaled transition was applied to the ledger`,
      resultingState: next.state,
      transitionRef: `satvm:live:${entry.action.toLowerCase()}:${txHashRaw}`,
      createdAt: new Date().toISOString(),
    });
    await commitTransition(next, receipt, entry.id);
    await rememberProcessedDraw(entry.fingerprint, receipt);
    if (entry.txFingerprint) {
      await rememberSeenTx({
        fingerprint: entry.txFingerprint,
        txHash: txHashRaw,
        positionId: entry.positionId,
        action: entry.action,
        amount: entry.amount,
        nonce: entry.nonce,
        createdAt: entry.createdAt,
      });
    }
    return NextResponse.json({ ok: true, resolution, receipt, position: next });
  });
}

export const GET = withStorageErrorHandling(getHandler);
export const POST = withStorageErrorHandling(postHandler);
