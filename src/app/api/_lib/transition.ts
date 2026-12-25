import { getTachiAdapter, isLiveMode } from "@/lib/tachi";
import { isTachiLiveError } from "@/lib/tachi/errors";
import type { TachiTransitionReceipt, TransitionReconciliation } from "@/lib/tachi/adapter";
import type { DecisionReceipt, LoanTerms } from "@/lib/domain/types";
import { createHash } from "node:crypto";
import {
  blockingJournals,
  claimSeenTx,
  deleteTransitionJournal,
  journalIdForFingerprint,
  prepareTransitionJournal,
  rememberSeenTx,
  updateTransitionJournal,
} from "@/lib/store";
import type { TransitionJournalEntry } from "@/lib/domain/types";
import { canonicalVaultRef } from "@/lib/wallet/address";

export function txFingerprint(txHex: string): string {
  const normalized = txHex.trim().replace(/^0x/i, "").replace(/\s+/g, "").toLowerCase();
  return createHash("sha256").update(Buffer.from(normalized, "hex")).digest("hex");
}

/**
 * Shared live-transition submission for /api/draw, /api/repay and /api/unlock.
 *
 * Ordering is the safety property, and it is decided here so the three
 * routes cannot diverge:
 *
 * 1. The txHex fingerprint is atomically CLAIMED for this exact transition
 *    context before anything is broadcast. Two concurrent transitions on
 *    different positions presenting the same bytes cannot both pass: the
 *    loser sees the existing claim and is refused. Reuse for another
 *    position, action, amount, or nonce is refused; an exact-context retry
 *    of the same bytes remains allowed.
 * 2. A write-ahead journal entry is durably persisted BEFORE broadcast. If
 *    the process dies after the daemon accepts the transaction but before
 *    the local commit lands, recovery finds the journal, freezes the
 *    position, and binds the idempotency fingerprint to a reconciliation
 *    receipt instead of letting a retry broadcast a second transaction.
 * 3. Only then is the transaction broadcast. Success marks the journal
 *    BROADCAST and the route clears it inside the same backend step that
 *    commits position plus receipt. An ambiguous outcome marks it PENDING.
 *    A definitive rejection deletes the journal so a corrected retry is
 *    possible; the seen-tx claim is kept, so those exact bytes still cannot
 *    be repurposed for a different transition.
 *
 * A position with a RECONCILE_REQUIRED journal refuses every new live
 * transition until an operator reconciles or resets.
 */
/** Shared live-mode refusal when the client omitted a signed transaction. */
export const MISSING_LIVE_TXHEX_REASON = "Live mode requires a real Taurus-signed txHex to broadcast";

export type TransitionOutcome =
  | { ok: true; transition: TachiTransitionReceipt; journalId?: string }
  | {
      ok: false;
      reason: string;
      pending?: boolean;
      pendingTxHash?: string;
      journalId?: string;
      journaled?: boolean;
      /** True when live mode refused because the client omitted txHex. */
      missingTxHex?: boolean;
    };

export function pendingTransitionRef(txHash?: string): string {
  return `satvm:live:pending:${txHash ?? "unknown"}`;
}

export function isPendingReceipt(receipt: DecisionReceipt): boolean {
  return receipt.result === "DENY" && (receipt.transitionRef?.startsWith("satvm:live:pending:") ?? false);
}

export function pendingTxHashFromReceipt(receipt: DecisionReceipt): string | undefined {
  if (!isPendingReceipt(receipt)) return undefined;
  const hash = receipt.transitionRef?.slice("satvm:live:pending:".length);
  return hash && hash !== "unknown" ? hash : undefined;
}

export async function reconcilePendingReceipt(
  receipt: DecisionReceipt,
): Promise<TransitionReconciliation> {
  const txHash = pendingTxHashFromReceipt(receipt);
  if (!txHash) return { status: "pending", txHash: "", log: "no daemon hash was journaled for this broadcast" };
  const adapter = getTachiAdapter();
  if (!adapter.reconcileTransition) return { status: "pending", txHash, log: "adapter cannot reconcile by hash" };
  return adapter.reconcileTransition(txHash);
}
export async function submitLiveTransition(input: {
  positionId: string;
  action: "DRAW" | "REPAY" | "UNLOCK";
  amount: number;
  nonce: number;
  /** Idempotency fingerprint of the signed request; keys the journal. */
  fingerprint: string;
  proofDigest?: string;
  /** Server loan terms locked for a DRAW; journaled for reconciliation. */
  loanTerms?: LoanTerms;
  txHex?: string;
  vaultRef: string;
  requireTxHexInLiveMode?: boolean;
}): Promise<TransitionOutcome> {
  const { requireTxHexInLiveMode, fingerprint, nonce, loanTerms, ...transitionInput } = input;
  transitionInput.vaultRef = canonicalVaultRef(transitionInput.vaultRef);

  if (!isLiveMode()) {
    try {
      const transition = await getTachiAdapter().submitCreditTransition(transitionInput);
      return { ok: true, transition };
    } catch (error) {
      return { ok: false, reason: error instanceof Error && error.message ? error.message : "Transition failed" };
    }
  }

  if (requireTxHexInLiveMode && !transitionInput.txHex) {
    return { ok: false, reason: MISSING_LIVE_TXHEX_REASON, missingTxHex: true };
  }

  const blocking = await blockingJournals(transitionInput.positionId);
  if (blocking.length > 0) {
    return {
      ok: false,
      reason:
        "This position has an unresolved broadcast journal from a previous crash or ambiguous outcome; " +
        "it is frozen pending operator reconciliation and no new live transition will be broadcast",
      pending: true,
      pendingTxHash: blocking[0].txHash,
      journalId: blocking[0].id,
    };
  }

  const txFp = transitionInput.txHex ? txFingerprint(transitionInput.txHex) : undefined;
  const journalId = journalIdForFingerprint(fingerprint);
  const now = new Date().toISOString();

  if (txFp) {
    let existing;
    try {
      existing = await claimSeenTx({
        fingerprint: txFp,
        positionId: transitionInput.positionId,
        action: transitionInput.action,
        amount: transitionInput.amount,
        nonce,
        createdAt: now,
      });
    } catch (error) {
      return {
        ok: false,
        reason: `Could not durably claim the transaction before broadcast; refusing to broadcast: ${error instanceof Error ? error.message : "storage error"}`,
      };
    }
    if (
      existing &&
      (existing.positionId !== transitionInput.positionId ||
        existing.action !== transitionInput.action ||
        existing.amount !== transitionInput.amount ||
        (existing.nonce !== undefined && existing.nonce !== nonce))
    ) {
      return {
        ok: false,
        reason: "This txHex was already used for a different transition; refusing reuse",
      };
    }
  }

  const journal: TransitionJournalEntry = {
    id: journalId,
    fingerprint,
    positionId: transitionInput.positionId,
    vaultRef: transitionInput.vaultRef,
    action: transitionInput.action,
    amount: transitionInput.amount,
    nonce,
    ...(loanTerms ? { loanTerms } : {}),
    ...(txFp ? { txFingerprint: txFp } : {}),
    status: "PREPARED",
    createdAt: now,
    updatedAt: now,
  };
  let existingJournal;
  try {
    existingJournal = await prepareTransitionJournal(journal);
  } catch (error) {
    return {
      ok: false,
      reason: `Could not durably journal the transition before broadcast; refusing to broadcast: ${error instanceof Error ? error.message : "storage error"}`,
    };
  }
  if (existingJournal) {
    // A previous attempt with this exact signed request already journaled
    // (and may already have broadcast). Never broadcast again blind.
    return {
      ok: false,
      reason:
        "This transition was already journaled by a previous attempt and its broadcast outcome is not " +
        "locally committed; refusing to re-broadcast pending reconciliation",
      pending: true,
      pendingTxHash: existingJournal.txHash,
      journalId,
      journaled: true,
    };
  }
  try {
    const transition = await getTachiAdapter().submitCreditTransition(transitionInput);
    try {
      await updateTransitionJournal({
        ...journal,
        status: "BROADCAST",
        txHash: transition.txHash,
        transitionRef: transition.transitionRef,
        updatedAt: new Date().toISOString(),
      });
      if (txFp) {
        await rememberSeenTx({
          fingerprint: txFp,
          txHash: transition.txHash,
          positionId: transitionInput.positionId,
          action: transitionInput.action,
          amount: transitionInput.amount,
          nonce,
          createdAt: now,
        });
      }
    } catch (error) {
      // The daemon accepted it but the journal update failed. Report pending
      // so the route freezes and journals the hash instead of committing a
      // position state the store cannot prove.
      return {
        ok: false,
        reason: `Broadcast accepted but journal update failed; reconcile before retrying: ${error instanceof Error ? error.message : "storage error"}`,
        pending: true,
        pendingTxHash: transition.txHash,
        journalId,
        journaled: true,
      };    }
    return { ok: true, transition, journalId };
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : "Live credit transition failed";
    if (isTachiLiveError(error, "UNCONFIRMED")) {
      try {
        await updateTransitionJournal({
          ...journal,
          status: "PENDING",
          txHash: error.txHash,
          updatedAt: new Date().toISOString(),
        });
        if (txFp) {
          await rememberSeenTx({
            fingerprint: txFp,
            txHash: error.txHash,
            positionId: transitionInput.positionId,
            action: transitionInput.action,
            amount: transitionInput.amount,
            nonce,
            createdAt: now,
          });
        }
      } catch {
        // The PREPARED journal already on disk is enough for recovery to
        // freeze the position; the hash is also returned to the caller.
      }
      return { ok: false, reason, pending: true, pendingTxHash: error.txHash, journalId, journaled: true };
    }
    // Definitive rejection: no broadcast landed, so the journal can go and a
    // corrected retry may proceed. The seen-tx claim stays.
    await deleteTransitionJournal(journalId).catch(() => undefined);
    return { ok: false, reason };
  }
}
