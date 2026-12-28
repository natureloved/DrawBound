import { NextResponse } from "next/server";
import { creditGate } from "@/lib/contracts/credit-gate";
import { assertPositionInvariants } from "@/lib/domain/invariants";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";
import { getTachiAdapter, isLiveMode } from "@/lib/tachi";
import { calculateCreditLimit } from "@/lib/domain/covenant";
import { applyDrawIssuance, isValidLoanTerms, presentCredit, serverLoanTerms } from "@/lib/domain/credit";
import { protocolNow } from "@/lib/domain/clock";
import { preparePosition } from "@/lib/credit-observe";
import { deriveHealthProof } from "@/lib/proofs/derive";
import { fetchLiveLoanHealthProof } from "@/lib/proofs/oracle-client";
import { verifyNormalizedProof } from "@/lib/proofs/verify";
import { env } from "@/lib/config/env";
import { authenticateAction } from "@/lib/auth/action-auth";
import { matchesRestoreKeyHash, restoreKeyHashFor } from "@/lib/auth/possession";
import { revokeSessionsForPosition } from "@/lib/auth/sessions";
import { badRequest, guardRateLimit, withStorageErrorHandling, nonceConflict, readJsonBody, validateTxHexField } from "@/app/api/_lib/http";
import {
  isPendingReceipt,
  pendingTransitionRef,
  pendingTxHashFromReceipt,
  reconcilePendingReceipt,
  submitLiveTransition,
} from "@/app/api/_lib/transition";import type { CreditPosition, LoanHealthProof } from "@/lib/domain/types";
import {
  addReceipt,
  archiveProof,
  commitTransition,
  forgetProcessedDraw,
  deleteTransitionJournal,
  journalIdForFingerprint,
  getPosition,
  getProcessedDraw,
  getTransitionJournal,
  rememberProcessedDraw,
  savePosition,
  setProof,
  transitionFingerprint,
  withPositionLock,
} from "@/lib/store";

export const dynamic = "force-dynamic";

/**
 * Restore-pin policy on an ALLOW draw: the drawing session becomes the
 * restore credential only when no pin exists, it already holds the pin, or
 * it proved bound vault ownership at connect. A session that somehow draws
 * on a position pinned to another key must not overwrite that pin and lock
 * the owner out.
 */
function restorePinForDraw(
  position: CreditPosition,
  session: { publicKey: string; ownershipVerified: boolean },
): string {
  if (
    // A live ALLOW means the chain accepted a transaction signed by the
    // vault's own user key, which is the strongest ownership proof there is.
    isLiveMode() ||
    !position.restoreKeyHash ||
    session.ownershipVerified ||
    matchesRestoreKeyHash(position.restoreKeyHash, session.publicKey)
  ) {
    return restoreKeyHashFor(session.publicKey);
  }
  return position.restoreKeyHash;
}

async function postHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;

  const body = await readJsonBody(request);
  const txHexError = validateTxHexField(body);
  if (txHexError) return txHexError;
  const auth = await authenticateAction(request, body, "DRAW");
  if (!auth.ok) return auth.response;
  const { position: before, amount, nonce } = auth.value;

  if (amount <= 0) return badRequest("Draw amount must be a positive whole unit");

  // Idempotency keys on the transition identity (position + action + amount +
  // nonce + signer), which is time-independent, so a retried signed request
  // returns the original receipt. The whole gate runs under the per-position
  // lock: read -> evaluate -> write is a single atomic step, so two concurrent
  // approved draws cannot both pass the checks and clobber each other.
  const fingerprint = transitionFingerprint(before.id, "DRAW", amount, nonce, auth.value.session.publicKey);

  return withPositionLock(before.id, async () => {
    const previousReceipt = await getProcessedDraw(fingerprint);
    if (previousReceipt && isPendingReceipt(previousReceipt)) {
      // Ambiguous broadcast journal: a retry reconciles by hash, it never
      // re-broadcasts and it is not blocked forever. Committed applies the
      // draw to the ledger, failed clears the journal and falls through to
      // a fresh attempt, pending keeps blocking.
      const atJournal = (await getPosition(before.id)) ?? before;
      const pendingTxHash = pendingTxHashFromReceipt(previousReceipt);
      if (atJournal.nonce !== nonce) {
        return NextResponse.json({
          decision: "DENY",
          reason: "A previous ambiguous draw broadcast is journaled and the position has since moved; reconcile manually before retrying",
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
        // The pending denial froze the position; the broadcast never
        // landed, so restore the pre-draw state before the fresh attempt.
        if (atJournal.state === "FROZEN" && previousReceipt.previousState !== "FROZEN") {
          await savePosition({ ...atJournal, state: previousReceipt.previousState });
        }
      } else {
        // Apply the exact server terms journaled before broadcast. The
        // position itself has no terms on a first draw, and operator env
        // config may have changed since submission; falling back to
        // atJournal.loanTerms/defaults would silently re-price the loan.
        const journal = await getTransitionJournal(journalIdForFingerprint(fingerprint));
        const journalTerms = journal?.loanTerms;
        if (journalTerms !== undefined && !isValidLoanTerms(journalTerms)) {
          return NextResponse.json({
            decision: "DENY",
            reason: "Reconciled draw committed on chain but its journaled loan terms are malformed; reconcile manually",
            receipt: previousReceipt,
            position: atJournal,
            pendingTxHash,
            reconcile: true,
            idempotent: true,
          });
        }
        const issued = applyDrawIssuance(atJournal, amount, protocolNow(), journalTerms ?? atJournal.loanTerms);
        const next = {
          ...issued,
          restoreKeyHash: restorePinForDraw(atJournal, auth.value.session),
          state: "ACTIVE" as const,
          exitStatus: "LOCKED" as const,
          drawCount: atJournal.drawCount + 1,
          nonce: atJournal.nonce + 1,
        };
        try {
          assertPositionInvariants(next);
        } catch (error) {
          return NextResponse.json({
            decision: "DENY",
            reason: `Reconciled draw committed on chain but cannot be applied to the ledger: ${error instanceof Error ? error.message : "invariant failure"}; reconcile manually`,
            receipt: previousReceipt,
            position: atJournal,
            pendingTxHash,
            reconcile: true,
            idempotent: true,
          });
        }
        next.latestProof = deriveHealthProof(next);
        const receipt = createReceipt({
          id: createReceiptId(),
          positionId: atJournal.id,
          action: "DRAW",
          requestedAmount: amount,
          proofDigest: previousReceipt.proofDigest,
          previousState: previousReceipt.previousState,
          result: "ALLOW",
          reason: "Ambiguous draw broadcast reconciled as committed",
          resultingState: next.state,
          transitionRef: `satvm:live:draw:${reconciliation.txHash}`,
          createdAt: new Date().toISOString(),
        });
        await commitTransition(next, receipt, journalIdForFingerprint(fingerprint));
        await rememberProcessedDraw(fingerprint, receipt);
        if (isLiveMode()) revokeSessionsForPosition(atJournal.id, auth.value.session.token);
        return NextResponse.json({ decision: "ALLOW", receipt, position: next, idempotent: true, reconciled: true });
      }
    } else if (previousReceipt) {
      const current = (await getPosition(before.id)) ?? before;
      return NextResponse.json({ decision: previousReceipt.result, receipt: previousReceipt, position: current, idempotent: true });
    }

    // RE-READ inside the lock: `before` was resolved before any concurrent
    // request on this position could mutate it, so its nonce and debt are a
    // stale snapshot and must not gate the decision.
    let current = preparePosition((await getPosition(before.id)) ?? before, protocolNow());

    const stale = nonceConflict(nonce, current.nonce);
    if (stale) return stale;

    /**
     * Every refusal on this route: record why, return the same envelope.
     * The state is unchanged unless the covenant says the loan itself is
     * unhealthy (creditGate returns FROZEN).
     */
    const deny = async (reason: string, proof?: LoanHealthProof, resultingState?: CreditPosition["state"]) => {
      const next: CreditPosition = {
        ...current,
        state: resultingState ?? current.state,
      };
      await savePosition(next);
      if (proof) await setProof(current.id, proof);
      const receipt = createReceipt({
        id: createReceiptId(),
        positionId: current.id,
        action: "DRAW",
        requestedAmount: amount,
        proofDigest: proof?.digest,
        previousState: current.state,
        result: "DENY",
        reason,
        resultingState: next.state,
        createdAt: new Date().toISOString(),
      });
      await addReceipt(receipt);
      return NextResponse.json({ decision: "DENY", reason, receipt, position: next });
    };

    // In live mode the gate prices the draw against collateral read fresh
    // from the locked VTXO set, not the connect-time snapshot: post-draw
    // health is only meaningful against what the vault holds right now.
    if (isLiveMode()) {
      const adapter = getTachiAdapter();
      if (adapter.readVault) {
        try {
          const read = await adapter.readVault(current.vaultRef);
          current = {
            ...current,
            collateralSats: read.collateralSats,
            creditLimitUnits: calculateCreditLimit(read.collateralSats),
          };
        } catch (error) {
          return deny(
            `Live collateral read failed: ${error instanceof Error ? error.message : "chain read unavailable"}`,
          );
        }
      }
    }

    // Refresh a current, debt-aware health attestation so the gate evaluates the position's
    // REAL present health (collateral vs drawn debt), not a stale snapshot from connect/refresh.
    // Live mode and strict signed-proof mode fetch through the oracle/chain-read path; plain
    // fixture mode derives locally (fast, no network).
    const strictProofs = env.proofRelayPublicKeys().length > 0;
    let freshProof: LoanHealthProof;
    try {
      freshProof =
        isLiveMode() || strictProofs
          ? await fetchLiveLoanHealthProof({
              vaultRef: current.vaultRef,
              positionId: current.id,
              network: env.network(),
              debtUnits: current.totalDebtUnits ?? current.debtUnits,
              collateralSats: current.collateralSats,
            })
          : deriveHealthProof(current);
    } catch (error) {
      // In live mode a chain read that fails is a denial, not a fallback: the
      // alternative is approving a draw against collateral nobody observed.
      return deny(
        `Live health read failed: ${error instanceof Error ? error.message : "chain read unavailable"}`,
      );
    }
    const decision = verifyNormalizedProof(freshProof)
      ? creditGate(current, freshProof, amount, nonce)
      : { allowed: false, reason: "Loan-health proof failed verification", resultingState: current.state };

    if (!decision.allowed) {
      return deny(decision.reason, freshProof, decision.resultingState);
    }

    // Compute and assert the post-draw position BEFORE broadcast. Asserting
    // after the daemon commits would strand a real chain transition with
    // no ledger entry, receipt, or journal record.
    // Loan terms are operator-configured on the server, never borrower-
    // chosen: any loanPreset/interestRateBps/termDays/scheduleKind fields
    // in the request body are ignored (old clients keep working) and the
    // applied server terms are disclosed in the response credit. A draw
    // against zero debt (first draw, or re-draw after payoff) locks fresh
    // server terms; additional draws keep the open loan's locked terms.
    const terms =
      !current.loanTerms || (current.totalDebtUnits ?? current.debtUnits) === 0
        ? serverLoanTerms(protocolNow())
        : current.loanTerms;
    const issued = applyDrawIssuance(current, amount, protocolNow(), terms);
    const next = {
      ...issued,
      restoreKeyHash: restorePinForDraw(current, auth.value.session),
      state: "ACTIVE" as const,
      exitStatus: "LOCKED" as const,
      drawCount: current.drawCount + 1,
      nonce: current.nonce + 1,
    };
    try {
      assertPositionInvariants(next);
    } catch (error) {
      return deny(
        `Post-draw position would violate invariants: ${error instanceof Error ? error.message : "invariant failure"}`,
        freshProof,
      );
    }

    const txHex = typeof body.txHex === "string" && body.txHex.trim() ? body.txHex.trim() : undefined;
    const outcome = await submitLiveTransition({
      positionId: current.id,
      action: "DRAW",
      amount,
      nonce,
      fingerprint,
      proofDigest: freshProof.digest,
      loanTerms: terms,
      txHex,
      vaultRef: current.vaultRef,
      requireTxHexInLiveMode: true,
    });

    if (!outcome.ok) {
      // Freeze only when the outcome is unknown: a transaction may be on the
      // chain and must be reconciled first. A definitive refusal (missing,
      // undecodable or rejected txHex) moved nothing, so nothing changes.
      const ambiguous = Boolean(outcome.pending || outcome.pendingTxHash || outcome.journaled);
      const resultingState = ambiguous ? ("FROZEN" as const) : current.state;
      const receipt = createReceipt({
        id: createReceiptId(),
        positionId: current.id,
        action: "DRAW",
        requestedAmount: amount,
        proofDigest: freshProof.digest,
        previousState: current.state,
        result: "DENY",
        reason: outcome.reason,
        resultingState,
        // The daemon hash, when one exists, is what makes the ambiguous case
        // auditable: it is the transaction to reconcile.
        transitionRef: outcome.pending || outcome.pendingTxHash || outcome.journaled ? pendingTransitionRef(outcome.pendingTxHash) : undefined,
        createdAt: new Date().toISOString(),
      });
      const nextPosition: CreditPosition = { ...current, state: resultingState };
      if (ambiguous) await savePosition(nextPosition);
      await addReceipt(receipt);
      if (outcome.pending || outcome.pendingTxHash || outcome.journaled) {        await rememberProcessedDraw(fingerprint, receipt);
      }
      return NextResponse.json({
        decision: "DENY",
        reason: outcome.reason,
        receipt,
        position: nextPosition,
        ...(outcome.pending || outcome.journaled ? { pendingTxHash: outcome.pendingTxHash, reconcile: true } : {}),
      });
    }

    const transition = outcome.transition;
    // Keep the attestation current with the post-draw debt so the next gate sees real health,
    // and return the position WITH that proof so the UI never shows a stale ratio.
    const postDrawProof = deriveHealthProof(next);
    next.latestProof = postDrawProof;
    await archiveProof(freshProof);
    await archiveProof(postDrawProof);

    const receipt = createReceipt({
      id: createReceiptId(),
      positionId: current.id,
      action: "DRAW",
      requestedAmount: amount,
      proofDigest: freshProof.digest,
      previousState: current.state,
      result: "ALLOW",
      reason: decision.reason,
      resultingState: next.state,
      transitionRef: transition.transitionRef,
      createdAt: new Date().toISOString(),
    });
    // Position + receipt commit atomically: the debt that was actually drawn and
    // the receipt documenting it can never disagree.
    await commitTransition(next, receipt, outcome.journalId);
    await rememberProcessedDraw(fingerprint, receipt);
    if (isLiveMode()) revokeSessionsForPosition(current.id, auth.value.session.token);
    const presented = presentCredit(next, protocolNow());
    return NextResponse.json({
      decision: "ALLOW",
      receipt,
      position: presented.position,
      credit: presented.credit,
      // Live-execution metadata: the daemon hash, the epoch it committed in, and
      // whether the daemon confirmed it at all.
      ...(isLiveMode() ? { transition } : {}),
    });
  });
}

export const POST = withStorageErrorHandling(postHandler);
