import { getTachiAdapter, isLiveMode } from "@/lib/tachi";
import { isTachiLiveError } from "@/lib/tachi/errors";
import type { TachiTransitionReceipt, TransitionReconciliation } from "@/lib/tachi/adapter";
import type { DecisionReceipt } from "@/lib/domain/types";
import { createHash } from "node:crypto";
import { getSeenTx, rememberSeenTx } from "@/lib/store";

export function txFingerprint(txHex: string): string {
  const normalized = txHex.trim().replace(/^0x/i, "").replace(/\s+/g, "").toLowerCase();
  return createHash("sha256").update(Buffer.from(normalized, "hex")).digest("hex");
}

/**
 * Shared live-transition submission for /api/draw, /api/repay and /api/unlock.
 *
 * Two things are decided here rather than in each route, because they must not
 * diverge between them:
 *
 * 1. **`vaultRef` is always passed.** The allowlist and the network binding are
 *    properties of the vault, and a transition that does not name its vault cannot
 *    be checked against either.
 *
 * 2. **An ambiguous broadcast is reported as `pending`, not as a plain failure.**
 *    "The daemon accepted the transaction but we did not observe it commit" is a
 *    different fact from "the daemon rejected it": the first may still become a
 *    real on-chain transition, so the caller must journal the hash and never
 *    re-broadcast the same transition blindly. A rejection carries no hash and is
 *    safe to retry with a corrected transaction. A retry of an ambiguous
 *    broadcast must re-submit the exact same txHex bytes (the daemon treats a
 *    duplicate as accepted) and never rebuild or re-sign: a rebuild produces
 *    different bytes and a second transaction, and the daemon does not enforce
 *    transfer nonces — replay protection comes from spending the input VTXOs.
 */
export type TransitionOutcome =
  | { ok: true; transition: TachiTransitionReceipt }
  | {
      ok: false;
      reason: string;
      /**
       * True when the broadcast outcome is ambiguous (accepted but not
       * observed committed, or the broadcast call itself threw). The caller
       * MUST journal the denial receipt so a retry reconciles instead of
       * re-broadcasting — including when no hash is known yet.
       */
      pending?: boolean;
      pendingTxHash?: string;
    };

/** Journal reference for an ambiguous broadcast; "unknown" when no hash exists. */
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

/**
 * Ask the daemon what became of a journaled ambiguous broadcast. Never
 * re-broadcasts. A pending entry with no hash, a fixture adapter, or an
 * unreachable daemon all stay "pending": the journal keeps blocking blind
 * retries until a terminal answer exists.
 */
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
  proofDigest?: string;
  txHex?: string;
  vaultRef: string;
  /**
   * Live mode refuses a transition with no real signed transaction. Callers check
   * this themselves for the denial-receipt they write; the helper only enforces it
   * when asked, so fixture mode keeps its simulated path.
   */
  requireTxHexInLiveMode?: boolean;
}): Promise<TransitionOutcome> {
  const { requireTxHexInLiveMode, ...transitionInput } = input;
  // Seen-tx registry: the same txHex bytes may only ever serve the exact
  // transition context that first used them. Reuse for another position,
  // action, or amount is rejected before broadcast; an exact-context retry
  // (ambiguous broadcast) remains allowed.
  let fingerprint: string | undefined;
  if (isLiveMode() && transitionInput.txHex) {
    fingerprint = txFingerprint(transitionInput.txHex);
    const seen = await getSeenTx(fingerprint);
    if (
      seen &&
      (seen.positionId !== transitionInput.positionId ||
        seen.action !== transitionInput.action ||
        seen.amount !== transitionInput.amount)
    ) {
      return {
        ok: false,
        reason: "This txHex was already used for a different transition; refusing reuse",
      };
    }
  }
  if (requireTxHexInLiveMode && isLiveMode() && !transitionInput.txHex) {
    return { ok: false, reason: "Live mode requires a real Taurus-signed txHex to broadcast" };
  }
  // Bind the txHex to this transition context BEFORE broadcast: a crash
  // mid-broadcast must not leave bytes that a later request can re-purpose
  // for a different position, action or amount.
  if (fingerprint) {
    await rememberSeenTx({
      fingerprint,
      positionId: transitionInput.positionId,
      action: transitionInput.action,
      amount: transitionInput.amount,
      createdAt: new Date().toISOString(),
    });
  }
  try {
    const transition = await getTachiAdapter().submitCreditTransition(transitionInput);
    if (fingerprint) {
      await rememberSeenTx({
        fingerprint,
        txHash: transition.txHash,
        positionId: transitionInput.positionId,
        action: transitionInput.action,
        amount: transitionInput.amount,
        createdAt: new Date().toISOString(),
      });
    }
    return { ok: true, transition };
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : "Live credit transition failed";
    if (isTachiLiveError(error, "UNCONFIRMED")) {
      if (fingerprint) {
        await rememberSeenTx({
          fingerprint,
          txHash: error.txHash,
          positionId: transitionInput.positionId,
          action: transitionInput.action,
          amount: transitionInput.amount,
          createdAt: new Date().toISOString(),
        });
      }
      return { ok: false, reason, pending: true, pendingTxHash: error.txHash };
    }
    return { ok: false, reason };
  }
}
