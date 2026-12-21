import { NextResponse } from "next/server";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";
import { isLiveMode } from "@/lib/tachi";
import {
  isPendingReceipt,
  pendingTransitionRef,
  pendingTxHashFromReceipt,
  reconcilePendingReceipt,
  submitLiveTransition,
} from "@/app/api/_lib/transition";
import { assertPositionInvariants } from "@/lib/domain/invariants";
import { canTransition } from "@/lib/domain/state-machine";
import { authenticateAction } from "@/lib/auth/action-auth";
import { presentCredit } from "@/lib/domain/credit";
import { protocolNow } from "@/lib/domain/clock";
import { preparePosition } from "@/lib/credit-observe";
import { badRequest, guardRateLimit, withStorageErrorHandling, nonceConflict, readJsonBody, validateTxHexField } from "@/app/api/_lib/http";
import { addReceipt, commitTransition, forgetProcessedDraw, deleteTransitionJournal, journalIdForFingerprint, getPosition, getProcessedDraw, rememberProcessedDraw, transitionFingerprint, withPositionLock } from "@/lib/store";
export const dynamic = "force-dynamic";

async function postHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;

  const body = await readJsonBody(request);
  const txHexError = validateTxHexField(body);
  if (txHexError) return txHexError;
  const auth = await authenticateAction(request, body, "UNLOCK");
  if (!auth.ok) return auth.response;
  const { position: before, amount, nonce, session } = auth.value;

  if (amount !== 0) return badRequest("Unlock amount must be zero");

  const fingerprint = transitionFingerprint(before.id, "UNLOCK", amount, nonce, session.publicKey);

  return withPositionLock(before.id, async () => {
  const previousReceipt = await getProcessedDraw(fingerprint);
  if (previousReceipt && isPendingReceipt(previousReceipt)) {
    // Ambiguous broadcast journal: reconcile by hash, never re-broadcast,
    // never block forever. See draw route for the full contract.
    const atJournal = (await getPosition(before.id)) ?? before;
    const pendingTxHash = pendingTxHashFromReceipt(previousReceipt);
    if (atJournal.nonce !== nonce) {
      return NextResponse.json({
        decision: "DENY",
        reason: "A previous ambiguous unlock broadcast is journaled and the position has since moved; reconcile manually before retrying",
        receipt: previousReceipt,
        position: atJournal,
        pendingTxHash,
        reconcile: true,
        idempotent: true,
      });
    }
    const reconciliation = await reconcilePendingReceipt(previousReceipt);
    if (reconciliation.status === "pending") {
      return NextResponse.json({
        decision: "DENY",
        reason: previousReceipt.reason,
        receipt: previousReceipt,
        position: atJournal,
        pendingTxHash,
        reconcile: true,
        idempotent: true,
      });
    }
    if (reconciliation.status === "failed") {
      await forgetProcessedDraw(fingerprint);
        await deleteTransitionJournal(journalIdForFingerprint(fingerprint));
    } else {
      const next = { ...atJournal, state: "EXITED" as const, exitStatus: "EXITED" as const, nonce: atJournal.nonce + 1 };
      try {
        assertPositionInvariants(next);
      } catch (error) {
        return NextResponse.json({
          decision: "DENY",
          reason: `Reconciled unlock committed on chain but cannot be applied to the ledger: ${error instanceof Error ? error.message : "invariant failure"}; reconcile manually`,
          receipt: previousReceipt,
          position: atJournal,
          pendingTxHash,
          reconcile: true,
          idempotent: true,
        });
      }
      const receipt = createReceipt({
        id: createReceiptId(),
        positionId: atJournal.id,
        action: "UNLOCK",
        requestedAmount: 0,
        previousState: previousReceipt.previousState,
        result: "ALLOW",
        reason: "Ambiguous unlock broadcast reconciled as committed",
        resultingState: next.state,
        transitionRef: `satvm:live:unlock:${reconciliation.txHash}`,
        createdAt: new Date().toISOString(),
      });
      await commitTransition(next, receipt, journalIdForFingerprint(fingerprint));
      await rememberProcessedDraw(fingerprint, receipt);
      return NextResponse.json({ decision: "ALLOW", receipt, position: next, idempotent: true, reconciled: true });
    }
  } else if (previousReceipt) {
    const current = await getPosition(before.id);
    return NextResponse.json({ decision: previousReceipt.result, receipt: previousReceipt, position: current ?? before, idempotent: true });
  }

  // Re-read under the lock: the pre-lock snapshot in `before` cannot see a
  // transition that has already committed on this position.
  const current = preparePosition((await getPosition(before.id)) ?? before, protocolNow());

  const stale = nonceConflict(nonce, current.nonce);
  if (stale) return stale;

  // The documented unilateral exit is available only at zero debt and never re-runs on an exited position.
  if (current.state === "EXITED") {
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "UNLOCK",
      requestedAmount: 0,
      previousState: current.state,
      result: "DENY",
      reason: "Position has already exited",
      resultingState: current.state,
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    return NextResponse.json({ decision: "DENY", reason: receipt.reason, receipt, position: current });
  }
  if ((current.totalDebtUnits ?? current.debtUnits) !== 0) {
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "UNLOCK",
      requestedAmount: 0,
      previousState: current.state,
      result: "DENY",
      reason: "Collateral remains locked while debt is nonzero",
      resultingState: current.state,
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    return NextResponse.json({ decision: "DENY", reason: receipt.reason, receipt, position: current });
  }
  // State machine enforced: EMPTY has no collateral lifecycle to exit.
  if (!canTransition(current.state, "UNLOCK")) {
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "UNLOCK",
      requestedAmount: 0,
      previousState: current.state,
      result: "DENY",
      reason: `Position state ${current.state} does not permit UNLOCK`,
      resultingState: current.state,
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    return NextResponse.json({ decision: "DENY", reason: receipt.reason, receipt, position: current });
  }

  // Compute and assert the exited position BEFORE broadcast; the live
  // adapter additionally requires the transaction to spend exactly the
  // locked VTXO set and return total collateral, so EXITED can never be
  // recorded over stranded collateral.
  const next = { ...current, state: "EXITED" as const, exitStatus: "EXITED" as const, nonce: current.nonce + 1 };
  try {
    assertPositionInvariants(next);
  } catch (error) {
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "UNLOCK",
      requestedAmount: 0,
      previousState: current.state,
      result: "DENY",
      reason: `Post-unlock position would violate invariants: ${error instanceof Error ? error.message : "invariant failure"}`,
      resultingState: current.state,
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    return NextResponse.json({ decision: "DENY", reason: receipt.reason, receipt, position: current });
  }

  const txHex = typeof body.txHex === "string" && body.txHex.trim() ? body.txHex.trim() : undefined;
  const outcome = await submitLiveTransition({
    positionId: current.id,
    action: "UNLOCK",
    amount: 0,
    nonce,
    fingerprint,
    txHex,
    vaultRef: current.vaultRef,
    requireTxHexInLiveMode: true,
  });
  if (!outcome.ok) {
    const reason = outcome.reason;
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "UNLOCK",
      requestedAmount: 0,
      previousState: current.state,
      result: "DENY",
      reason,
      resultingState: current.state,
      transitionRef: outcome.pending || outcome.pendingTxHash || outcome.journaled ? pendingTransitionRef(outcome.pendingTxHash) : undefined,
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    if (outcome.pending || outcome.pendingTxHash || outcome.journaled) await rememberProcessedDraw(fingerprint, receipt);    return NextResponse.json({
      decision: "DENY",
      reason,
      receipt,
      position: current,
      ...(outcome.pending || outcome.journaled ? { pendingTxHash: outcome.pendingTxHash, reconcile: true } : {}),
    });
  }
  const transition = outcome.transition;

  const receipt = createReceipt({
    id: createReceiptId(),
    positionId: current.id,
    action: "UNLOCK",
    requestedAmount: 0,
    previousState: current.state,
    result: "ALLOW",
    reason: "Debt is zero; TAURUS unilateral exit path is available",
    resultingState: next.state,
    transitionRef: transition.transitionRef,
    createdAt: new Date().toISOString(),
  });
  await commitTransition(next, receipt, outcome.journalId);
  await rememberProcessedDraw(fingerprint, receipt);
  const presented = presentCredit(next, protocolNow());
  return NextResponse.json({
    decision: "ALLOW",
    receipt,
    position: presented.position,
    credit: presented.credit,
    ...(isLiveMode() ? { transition } : {}),
  });
  });
}

export const POST = withStorageErrorHandling(postHandler);
