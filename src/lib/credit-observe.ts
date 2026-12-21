import { protocolNow } from "@/lib/domain/clock";
import { applyDefaultIfNeeded, normalizeCreditPosition, presentCredit, snapshotAccrual } from "@/lib/domain/credit";
import type { CreditPosition } from "@/lib/domain/types";
import { createReceipt, createReceiptId } from "@/lib/receipts/create";
import { addReceipt, getPosition, savePosition, withPositionLock } from "@/lib/store";

/**
 * Observe a position (default/liquidation transition when a trigger is met)
 * and return the live credit presentation. EXITED stays terminal.
 *
 * The passed position is only a hint: callers resolved it before this call,
 * so it may be a stale snapshot. The authoritative record is re-read inside
 * the per-position lock and every write is derived from that fresh record,
 * so observing can never roll back a concurrent transition's nonce or debt
 * by saving the stale snapshot back. Accrual-only changes are presented
 * live and NOT persisted (see applyDefaultIfNeeded), so polling this path
 * neither advances the stored accrual clock nor erases fractional interest.
 */
export async function observeAndPresent(position: CreditPosition, now = protocolNow()) {
  return withPositionLock(position.id, async () => {
    const fresh = (await getPosition(position.id)) ?? position;
    const normalized = normalizeCreditPosition(fresh);
    if (normalized.state === "EXITED") {
      return presentCredit(normalized, now);
    }
    const observed = applyDefaultIfNeeded(normalized, now);
    if (observed.changed) {
      // Version guard inside the lock: only persist the transition if the
      // record still matches the snapshot it was derived from. The lock
      // makes this belt-and-braces, but a nonce/debt mismatch must never
      // be overwritten regardless of how the caller obtained its copy.
      const current = await getPosition(position.id);
      if (!current || (current.nonce === normalized.nonce && current.debtUnits === normalized.debtUnits)) {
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
      } else {
        return presentCredit(normalizeCreditPosition(current), now);
      }
    }
    return presentCredit(observed.position, now);
  });
}

/** Snapshot accrual onto a mutable working copy used inside a transition lock. */
export function preparePosition(position: CreditPosition, now = protocolNow()): CreditPosition {
  const snapped = snapshotAccrual(normalizeCreditPosition(position), now);
  return applyDefaultIfNeeded(snapped, now).position;
}
