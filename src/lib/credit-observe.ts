import { protocolNow } from "@/lib/domain/clock";
import { applyDefaultIfNeeded, normalizeCreditPosition, presentCredit, snapshotAccrual } from "@/lib/domain/credit";
import type { CreditPosition } from "@/lib/domain/types";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";
import { addReceipt, savePosition } from "@/lib/store";

/**
 * Snapshot interest, persist a default/liquidation transition when a trigger
 * is met, and return the live credit presentation. EXITED stays terminal.
 */
export async function observeAndPresent(position: CreditPosition, now = protocolNow()) {
  const normalized = normalizeCreditPosition(position);
  if (normalized.state === "EXITED") {
    return presentCredit(normalized, now);
  }
  const observed = applyDefaultIfNeeded(normalized, now);
  if (observed.changed) {
    await savePosition(observed.position);
    if (observed.reason && observed.position.state !== normalized.state) {
      await addReceipt(
        createReceipt({
          id: createReceiptId(),
          positionId: observed.position.id,
          action: "DEFAULT",
          requestedAmount: observed.position.totalDebtUnits ?? observed.position.debtUnits,
          previousState: normalized.state,
          result: "ALLOW",
          reason: observed.reason,
          resultingState: observed.position.state,
          createdAt: now.toISOString(),
        }),
      );
    }
  }
  return presentCredit(observed.position, now);
}

/** Snapshot accrual onto a mutable working copy used inside a transition lock. */
export function preparePosition(position: CreditPosition, now = protocolNow()): CreditPosition {
  const snapped = snapshotAccrual(normalizeCreditPosition(position), now);
  return applyDefaultIfNeeded(snapped, now).position;
}
