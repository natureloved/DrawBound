import { getTachiAdapter, isLiveMode } from "@/lib/tachi";
import { isTachiLiveError } from "@/lib/tachi/errors";
import type { TachiTransitionReceipt } from "@/lib/tachi/adapter";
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
  | { ok: false; reason: string; pendingTxHash?: string };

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
      return { ok: false, reason, pendingTxHash: error.txHash };
    }
    return { ok: false, reason };
  }
}
