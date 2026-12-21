import type { Action, CreditState } from "./types";

const transitions: Record<CreditState, Partial<Record<Action, CreditState>>> = {
  EMPTY: {},
  COLLATERALIZED: { DRAW: "ACTIVE", REPAY: "COLLATERALIZED", UNLOCK: "UNLOCKABLE" },
  CREDIT_OPEN: { DRAW: "ACTIVE", REPAY: "CREDIT_OPEN", UNLOCK: "UNLOCKABLE" },
  ACTIVE: { DRAW: "ACTIVE", REPAY: "ACTIVE", UNLOCK: "ACTIVE" },
  // FROZEN deliberately permits REPAY/UNLOCK (to itself) and NOT DRAW: the
  // unilateral exit must stay available while frozen, but no new credit may be
  // opened from a frozen position.
  FROZEN: { REPAY: "FROZEN", UNLOCK: "FROZEN" },
  // Default and liquidation freeze new issuance. Repayment stays open so a
  // borrower can cure; unlock stays gated on zero debt by the unlock route.
  DEFAULTED: { REPAY: "DEFAULTED", UNLOCK: "DEFAULTED" },
  LIQUIDATING: { REPAY: "LIQUIDATING", UNLOCK: "LIQUIDATING" },
  REPAID: { DRAW: "ACTIVE", REPAY: "REPAID", UNLOCK: "UNLOCKABLE" },
  UNLOCKABLE: { UNLOCK: "EXITED", REPAY: "UNLOCKABLE" },
  EXITED: {},
};

export function canTransition(state: CreditState, action: Action): boolean {
  return transitions[state][action] !== undefined;
}

export function transitionState(state: CreditState, action: Action): CreditState {
  const next = transitions[state][action];
  if (!next) throw new Error(`Illegal transition: ${state} -> ${action}`);
  return next;
}

export function isDefaultState(state: CreditState): boolean {
  return state === "DEFAULTED" || state === "LIQUIDATING";
}
