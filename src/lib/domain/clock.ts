/**
 * Protocol clock. Production uses wall time; tests pin `now` so interest
 * accrual, maturity, and the TAURUS CSV window stay deterministic.
 */
let pinnedNow: Date | null = null;

export function protocolNow(): Date {
  return pinnedNow ? new Date(pinnedNow.getTime()) : new Date();
}

/** Test helper: pin or clear the protocol clock. */
export function setProtocolNow(now: Date | null): void {
  pinnedNow = now ? new Date(now.getTime()) : null;
}
