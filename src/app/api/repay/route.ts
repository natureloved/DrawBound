import { NextResponse } from "next/server";
import { assertPositionInvariants } from "@/lib/domain/invariants";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";
import { isLiveMode } from "@/lib/tachi";
import {
  isPendingReceipt,
  pendingTransitionRef,
  pendingTxHashFromReceipt,
  reconcilePendingReceipt,
  submitLiveTransition,
} from "@/app/api/_lib/transition";
import { canTransition } from "@/lib/domain/state-machine";
import type { CreditPosition } from "@/lib/domain/types";
import { applyRepayment, presentCredit } from "@/lib/domain/credit";
import { protocolNow } from "@/lib/domain/clock";
import { preparePosition } from "@/lib/credit-observe";
import { deriveHealthProof } from "@/lib/proofs/derive";
import { authenticateAction } from "@/lib/auth/action-auth";
import { badRequest, guardRateLimit, withStorageErrorHandling, nonceConflict, readJsonBody, validateTxHexField } from "@/app/api/_lib/http";
import { addReceipt, commitTransition, forgetProcessedDraw, deleteTransitionJournal, journalIdForFingerprint, getPosition, getProcessedDraw, rememberProcessedDraw, transitionFingerprint, withPositionLock } from "@/lib/store";
export const dynamic = "force-dynamic";

async function postHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;

  const body = await readJsonBody(request);
  const txHexError = validateTxHexField(body);
  if (txHexError) return txHexError;
  const auth = await authenticateAction(request, body, "REPAY");
  if (!auth.ok) return auth.response;
  const { position: before, amount, nonce, session } = auth.value;

  if (amount < 0) return badRequest("Repay amount cannot be negative");
  // A zero repay used to ALLOW and advance the nonce, burning the next
  // legitimate transition's nonce for no repayment. Reject before any
  // idempotency/journal state is touched.
  if (amount === 0) return badRequest("Repay amount must be at least 1 unit");
  // Repayment is always permitted (even while FROZEN) and capped at the outstanding debt.

  // Bound to the signer's public key (BIP-340 signatures are randomized, so the
  // signature bytes themselves cannot key idempotency). Runs under the position
  // lock like every transition.
  const fingerprint = transitionFingerprint(before.id, "REPAY", amount, nonce, session.publicKey);

  const applyRepay = (current: CreditPosition, amount: number): CreditPosition => {
    const applied = applyRepayment(current, amount, protocolNow());
    const next: CreditPosition = {
      ...applied.position,
      nonce: current.nonce + 1,
    };
    next.latestProof = deriveHealthProof(next);
    return next;
  };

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
        reason: "A previous ambiguous repay broadcast is journaled and the position has since moved; reconcile manually before retrying",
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
      const next = applyRepay(atJournal, amount);
      try {
        assertPositionInvariants(next);
      } catch (error) {
        return NextResponse.json({
          decision: "DENY",
          reason: `Reconciled repay committed on chain but cannot be applied to the ledger: ${error instanceof Error ? error.message : "invariant failure"}; reconcile manually`,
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
        action: "REPAY",
        requestedAmount: amount,
        previousState: previousReceipt.previousState,
        result: "ALLOW",
        reason: "Ambiguous repay broadcast reconciled as committed",
        resultingState: next.state,
        transitionRef: `satvm:live:repay:${reconciliation.txHash}`,
        createdAt: new Date().toISOString(),
      });
      await commitTransition(next, receipt, journalIdForFingerprint(fingerprint));
      await rememberProcessedDraw(fingerprint, receipt);
      return NextResponse.json({ decision: "ALLOW", receipt, position: next, idempotent: true, reconciled: true });
    }
  } else if (previousReceipt) {
    // Re-read so an idempotent replay reports the position's CURRENT state
    // rather than a snapshot a later transition has already superseded.
    const current = await getPosition(before.id);
    return NextResponse.json({
      decision: previousReceipt.result,
      receipt: previousReceipt,
      position: current ?? before,
      idempotent: true,
    });
  }

  // Re-read under the lock so `current` reflects every transition that has
  // already committed, not the pre-lock snapshot in `before`.
  const current = preparePosition((await getPosition(before.id)) ?? before, protocolNow());
  const repayable = Math.min(amount, current.totalDebtUnits ?? current.debtUnits);

  const stale = nonceConflict(nonce, current.nonce);
  if (stale) return stale;

  // EXITED is terminal: repayment cannot reopen or mutate an exited position.
  if (current.state === "EXITED") {
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "REPAY",
      requestedAmount: amount,
      previousState: current.state,
      result: "DENY",
      reason: "Position has exited",
      resultingState: "EXITED",
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    return NextResponse.json({ decision: "DENY", reason: receipt.reason, receipt, position: current });
  }

  // State machine enforced: EMPTY has nothing to repay against. FROZEN and
  // UNLOCKABLE repayment stays permitted so the exit path remains reachable.
  if (!canTransition(current.state, "REPAY")) {
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "REPAY",
      requestedAmount: amount,
      previousState: current.state,
      result: "DENY",
      reason: `Position state ${current.state} does not permit REPAY`,
      resultingState: current.state,
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    return NextResponse.json({ decision: "DENY", reason: receipt.reason, receipt, position: current });
  }

  // Nothing owed means nothing to repay. Allowing it used to advance the
  // nonce and thaw a frozen position, which could strand a pending draw.
  if (repayable === 0) return badRequest("No outstanding debt to repay");

  // Compute and assert the post-repay position BEFORE broadcast.
  const next = applyRepay(current, amount);
  try {
    assertPositionInvariants(next);
  } catch (error) {
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "REPAY",
      requestedAmount: amount,
      previousState: current.state,
      result: "DENY",
      reason: `Post-repay position would violate invariants: ${error instanceof Error ? error.message : "invariant failure"}`,
      resultingState: current.state,
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    return NextResponse.json({ decision: "DENY", reason: receipt.reason, receipt, position: current });
  }

  const txHex = typeof body.txHex === "string" && body.txHex.trim() ? body.txHex.trim() : undefined;
  const outcome =
    repayable === 0 && isLiveMode()
      ? ({ ok: true, transition: undefined, journalId: undefined } as const)
      : await submitLiveTransition({
          positionId: current.id,
          action: "REPAY",
          amount: repayable,
          nonce,
          fingerprint,
          txHex,
          vaultRef: current.vaultRef,
          requireTxHexInLiveMode: true,
        });  if (!outcome.ok) {
    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "REPAY",
      requestedAmount: amount,
      previousState: current.state,
      result: "DENY",
      reason: outcome.reason,
      resultingState: current.state,
      transitionRef: outcome.pending || outcome.pendingTxHash || outcome.journaled ? pendingTransitionRef(outcome.pendingTxHash) : undefined,
      createdAt: new Date().toISOString(),
    });
    await addReceipt(receipt);
    if (outcome.pending || outcome.pendingTxHash || outcome.journaled) await rememberProcessedDraw(fingerprint, receipt);    return NextResponse.json({
      decision: "DENY",
      reason: outcome.reason,
      receipt,
      position: current,
      ...(outcome.pending || outcome.journaled ? { pendingTxHash: outcome.pendingTxHash, reconcile: true } : {}),
    });
  }
  const transition = outcome.transition;

  const receipt = createReceipt({
    id: createReceiptId(),
    positionId: current.id,
    action: "REPAY",
    requestedAmount: amount,
    previousState: current.state,
    result: "ALLOW",
    reason: repayable ? "Repayment accepted while collateral remains locked" : "No outstanding debt to repay",
    resultingState: next.state,
    transitionRef: transition?.transitionRef,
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
    repayment: {
      interestPaidUnits: Math.min(repayable, current.accruedInterestUnits ?? 0),
      principalPaidUnits: repayable - Math.min(repayable, current.accruedInterestUnits ?? 0),
    },
    ...(isLiveMode() && transition ? { transition } : {}),
  });
  });
}

export const POST = withStorageErrorHandling(postHandler);
