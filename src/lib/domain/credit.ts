import { env } from "../config/env";
import { collateralSatsPerUnit } from "./covenant";
import type {
  CreditPosition,
  DefaultTrigger,
  LenderRecourse,
  LoanTerms,
  RepaymentScheduleItem,
  ScheduleKind,
  TimelockView,
} from "./types";

/** Ledger ticker for DrawBound-issued BTC-backed credit units. Not an on-chain token. */
export const CREDIT_UNIT_TICKER = "dbSTRC";

/** Actual/365 day-count, in milliseconds. Integer math only. */
export const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/** Bitcoin target spacing used only to estimate the CSV window in wall time. */
export const BLOCK_MS = 10 * 60 * 1000;

export const LOAN_PRESETS = {
  short: {
    id: "short",
    label: "30-day · 5.00% APR · bullet",
    interestRateBps: 500,
    termDays: 30,
    scheduleKind: "BULLET" as const,
  },
  standard: {
    id: "standard",
    label: "90-day · 8.00% APR · bullet",
    interestRateBps: 800,
    termDays: 90,
    scheduleKind: "BULLET" as const,
  },
  installment: {
    id: "installment",
    label: "180-day · 12.00% APR · monthly",
    interestRateBps: 1200,
    termDays: 180,
    scheduleKind: "INSTALLMENT" as const,
  },
} as const;

export type LoanPresetId = keyof typeof LOAN_PRESETS;

export interface LoanTermsInput {
  preset?: string;
  interestRateBps?: number;
  termDays?: number;
  scheduleKind?: string;
}

export function defaultLoanTerms(openedAt: Date): LoanTerms {
  return termsFromPreset("standard", openedAt);
}

export function termsFromPreset(preset: LoanPresetId, openedAt: Date): LoanTerms {
  const spec = LOAN_PRESETS[preset];
  return lockTerms(
    {
      preset: spec.id,
      interestRateBps: spec.interestRateBps,
      termDays: spec.termDays,
      scheduleKind: spec.scheduleKind,
    },
    openedAt,
  );
}

function lockTerms(
  spec: { preset: string; interestRateBps: number; termDays: number; scheduleKind: ScheduleKind },
  openedAt: Date,
): LoanTerms {
  const maturity = new Date(openedAt.getTime() + spec.termDays * 24 * 60 * 60 * 1000);
  return {
    preset: spec.preset,
    interestRateBps: spec.interestRateBps,
    termDays: spec.termDays,
    scheduleKind: spec.scheduleKind,
    openedAt: openedAt.toISOString(),
    maturityAt: maturity.toISOString(),
    dayCount: "ACT/365",
    compounding: "simple",
  };
}

/**
 * Parse borrower-selected terms. Unknown presets and out-of-range rates fail
 * closed so a draw cannot silently pick an unbounded APR or a zero-day term.
 */
export function parseLoanTerms(input: LoanTermsInput | undefined, openedAt: Date): LoanTerms {
  if (!input || (!input.preset && input.interestRateBps == null && input.termDays == null && !input.scheduleKind)) {
    return defaultLoanTerms(openedAt);
  }
  if (input.preset) {
    if (!(input.preset in LOAN_PRESETS)) {
      throw new Error(`Unknown loan preset "${input.preset}"; use short, standard, or installment`);
    }
    return termsFromPreset(input.preset as LoanPresetId, openedAt);
  }
  const interestRateBps = input.interestRateBps ?? env.defaultInterestRateBps();
  const termDays = input.termDays ?? env.defaultTermDays();
  const scheduleKind = (input.scheduleKind ?? "BULLET") as ScheduleKind;
  if (!Number.isInteger(interestRateBps) || interestRateBps < 0 || interestRateBps > 10_000) {
    throw new Error("interestRateBps must be an integer between 0 and 10000");
  }
  if (!Number.isInteger(termDays) || termDays < 1 || termDays > 3650) {
    throw new Error("termDays must be an integer between 1 and 3650");
  }
  if (scheduleKind !== "BULLET" && scheduleKind !== "INSTALLMENT") {
    throw new Error("scheduleKind must be BULLET or INSTALLMENT");
  }
  return lockTerms({ preset: "custom", interestRateBps, termDays, scheduleKind }, openedAt);
}

/** Fill STRC accounting fields on a position loaded from an older store. */
export function normalizeCreditPosition(position: CreditPosition): CreditPosition {
  const accruedInterestUnits = Number.isInteger(position.accruedInterestUnits) ? position.accruedInterestUnits! : 0;
  let principalUnits = Number.isInteger(position.principalUnits) ? position.principalUnits! : position.debtUnits;
  // Legacy writers still mutate debtUnits alone. If principal was left at 0
  // while debtUnits is outstanding and no interest has been recorded, treat
  // debtUnits as principal so restore gates and health stay honest.
  if (principalUnits === 0 && accruedInterestUnits === 0 && position.debtUnits > 0) {
    principalUnits = position.debtUnits;
  }
  const totalDebtUnits = principalUnits + accruedInterestUnits;
  return {
    ...position,
    creditUnit: CREDIT_UNIT_TICKER,
    principalUnits,
    accruedInterestUnits,
    totalDebtUnits,
    issuedCreditUnits: Number.isInteger(position.issuedCreditUnits) && position.issuedCreditUnits! > 0
      ? position.issuedCreditUnits!
      : Math.max(position.issuedCreditUnits ?? 0, principalUnits),
    debtUnits: totalDebtUnits,
    lastAccrualAt: position.lastAccrualAt ?? position.loanTerms?.openedAt,
  };
}

export function obligationUnits(position: Pick<CreditPosition, "debtUnits" | "totalDebtUnits" | "principalUnits" | "accruedInterestUnits">): number {
  if (Number.isInteger(position.totalDebtUnits)) return position.totalDebtUnits!;
  const principal = Number.isInteger(position.principalUnits) ? position.principalUnits! : position.debtUnits;
  const interest = Number.isInteger(position.accruedInterestUnits) ? position.accruedInterestUnits! : 0;
  return principal + interest;
}

/**
 * Simple interest accrued since lastAccrualAt, in whole credit units, floored.
 * Accrual is Actual/365 and never compounds: unpaid interest does not itself
 * earn interest. Zero principal or a non-positive rate yields zero.
 */
export function pendingInterestUnits(position: CreditPosition, now: Date): number {
  const normalized = normalizeCreditPosition(position);
  const principal = normalized.principalUnits ?? 0;
  const rate = normalized.loanTerms?.interestRateBps ?? 0;
  if (principal <= 0 || rate <= 0) return 0;
  const last = Date.parse(normalized.lastAccrualAt ?? normalized.loanTerms?.openedAt ?? "");
  if (!Number.isFinite(last)) return 0;
  const elapsed = Math.max(0, now.getTime() - last);
  if (elapsed <= 0) return 0;
  const units = (BigInt(principal) * BigInt(rate) * BigInt(elapsed)) / (10000n * BigInt(YEAR_MS));
  return units > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(units);
}

/** Snapshot pending interest onto the position and advance the accrual clock. */
export function snapshotAccrual(position: CreditPosition, now: Date): CreditPosition {
  const normalized = normalizeCreditPosition(position);
  const pending = pendingInterestUnits(normalized, now);
  const accruedInterestUnits = (normalized.accruedInterestUnits ?? 0) + pending;
  const principalUnits = normalized.principalUnits ?? 0;
  const totalDebtUnits = principalUnits + accruedInterestUnits;
  return {
    ...normalized,
    accruedInterestUnits,
    totalDebtUnits,
    debtUnits: totalDebtUnits,
    lastAccrualAt: now.toISOString(),
  };
}

/** Live view: stored snapshot plus interest accrued since lastAccrualAt. */
export function withLiveAccrual(position: CreditPosition, now: Date): CreditPosition {
  const normalized = normalizeCreditPosition(position);
  const pending = pendingInterestUnits(normalized, now);
  const accruedInterestUnits = (normalized.accruedInterestUnits ?? 0) + pending;
  const principalUnits = normalized.principalUnits ?? 0;
  const totalDebtUnits = principalUnits + accruedInterestUnits;
  return {
    ...normalized,
    accruedInterestUnits,
    totalDebtUnits,
    debtUnits: totalDebtUnits,
  };
}

export function applyDrawIssuance(
  position: CreditPosition,
  amount: number,
  now: Date,
  terms?: LoanTerms,
): CreditPosition {
  const snapped = snapshotAccrual(position, now);
  const loanTerms = snapped.loanTerms ?? terms ?? defaultLoanTerms(now);
  const principalUnits = (snapped.principalUnits ?? 0) + amount;
  const accruedInterestUnits = snapped.accruedInterestUnits ?? 0;
  const totalDebtUnits = principalUnits + accruedInterestUnits;
  return {
    ...snapped,
    loanTerms,
    principalUnits,
    accruedInterestUnits,
    totalDebtUnits,
    issuedCreditUnits: (snapped.issuedCreditUnits ?? 0) + amount,
    debtUnits: totalDebtUnits,
    lastAccrualAt: now.toISOString(),
  };
}

export interface RepaymentApplication {
  position: CreditPosition;
  repayable: number;
  interestPaidUnits: number;
  principalPaidUnits: number;
}

/**
 * Interest-first repayment. Amount is capped at the live total obligation.
 * A full payoff retires the outstanding dbSTRC claim and, if the position
 * was in default, marks lender recourse SETTLED with the penalty waived.
 */
export function applyRepayment(position: CreditPosition, amount: number, now: Date): RepaymentApplication {
  const snapped = snapshotAccrual(position, now);
  const total = snapped.totalDebtUnits ?? snapped.debtUnits;
  const repayable = Math.min(Math.max(0, amount), total);
  const interestPaidUnits = Math.min(repayable, snapped.accruedInterestUnits ?? 0);
  const principalPaidUnits = repayable - interestPaidUnits;
  const accruedInterestUnits = (snapped.accruedInterestUnits ?? 0) - interestPaidUnits;
  const principalUnits = (snapped.principalUnits ?? 0) - principalPaidUnits;
  const totalDebtUnits = principalUnits + accruedInterestUnits;
  const cured = totalDebtUnits === 0;
  const recourse = snapped.recourse
    ? {
        ...snapped.recourse,
        settledUnits: (snapped.recourse.settledUnits ?? 0) + repayable,
        status: cured ? ("SETTLED" as const) : snapped.recourse.status,
        penaltyWaived: cured ? true : snapped.recourse.penaltyWaived,
      }
    : snapped.recourse;
  return {
    repayable,
    interestPaidUnits,
    principalPaidUnits,
    position: {
      ...snapped,
      principalUnits,
      accruedInterestUnits,
      totalDebtUnits,
      debtUnits: totalDebtUnits,
      lastAccrualAt: now.toISOString(),
      recourse,
      state: cured ? "REPAID" : snapped.state,
      exitStatus: cured ? "AVAILABLE" : snapped.exitStatus,
    },
  };
}

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 24 * 60 * 60 * 1000).toISOString();
}

function interestForPeriod(principal: number, rateBps: number, days: number): number {
  if (principal <= 0 || rateBps <= 0 || days <= 0) return 0;
  const units = (BigInt(principal) * BigInt(rateBps) * BigInt(days)) / (10000n * 365n);
  return Number(units);
}

/**
 * Deterministic repayment schedule from locked terms and current balances.
 * Bullet loans show monthly interest checkpoints plus a maturity balloon.
 * Installment loans split remaining principal evenly across remaining months.
 */
export function repaymentSchedule(position: CreditPosition, now: Date): RepaymentScheduleItem[] {
  const live = withLiveAccrual(position, now);
  const terms = live.loanTerms;
  if (!terms || (live.principalUnits ?? 0) + (live.accruedInterestUnits ?? 0) === 0) return [];
  const items: RepaymentScheduleItem[] = [];
  const opened = terms.openedAt;
  const months = Math.max(1, Math.ceil(terms.termDays / 30));
  if (terms.scheduleKind === "BULLET") {
    for (let i = 1; i < months; i += 1) {
      const dueAt = addDays(opened, Math.min(terms.termDays, i * 30));
      const interestDueUnits = interestForPeriod(live.principalUnits ?? 0, terms.interestRateBps, 30);
      items.push({
        index: i,
        kind: "INTEREST_CHECKPOINT",
        dueAt,
        principalDueUnits: 0,
        interestDueUnits,
        totalDueUnits: interestDueUnits,
        status: Date.parse(dueAt) <= now.getTime() ? "DUE" : "SCHEDULED",
      });
    }
    const maturityInterest = live.accruedInterestUnits ?? 0;
    items.push({
      index: items.length + 1,
      kind: "MATURITY",
      dueAt: terms.maturityAt,
      principalDueUnits: live.principalUnits ?? 0,
      interestDueUnits: maturityInterest,
      totalDueUnits: (live.principalUnits ?? 0) + maturityInterest,
      status: Date.parse(terms.maturityAt) <= now.getTime() ? "DUE" : "SCHEDULED",
    });
    return items;
  }

  const remainingPrincipal = live.principalUnits ?? 0;
  const base = Math.floor(remainingPrincipal / months);
  let allocated = 0;
  for (let i = 1; i <= months; i += 1) {
    const dueAt = i === months ? terms.maturityAt : addDays(opened, Math.min(terms.termDays, i * 30));
    const principalDueUnits = i === months ? remainingPrincipal - allocated : base;
    allocated += principalDueUnits;
    const interestDueUnits =
      i === 1
        ? (live.accruedInterestUnits ?? 0) + interestForPeriod(remainingPrincipal, terms.interestRateBps, 30)
        : interestForPeriod(remainingPrincipal - (allocated - principalDueUnits), terms.interestRateBps, 30);
    items.push({
      index: i,
      kind: "INSTALLMENT",
      dueAt,
      principalDueUnits,
      interestDueUnits,
      totalDueUnits: principalDueUnits + interestDueUnits,
      status: Date.parse(dueAt) <= now.getTime() ? "DUE" : "SCHEDULED",
    });
  }
  return items;
}

export function healthBpsFor(position: CreditPosition, now: Date): number {
  const live = withLiveAccrual(position, now);
  const obligationSats = (live.totalDebtUnits ?? live.debtUnits) * collateralSatsPerUnit();
  if (live.collateralSats <= 0) return 0;
  if (obligationSats <= 0) return 65000;
  return Math.min(65000, Math.floor((live.collateralSats / obligationSats) * 10000));
}

export function liquidationHealthBps(): number {
  return env.liquidationHealthBps();
}

export function csvBlocks(): number {
  return env.taurusCsvBlocks();
}

export function penaltyUnitsFor(principalUnits: number): number {
  const bps = env.liquidationPenaltyBps();
  if (principalUnits <= 0 || bps <= 0) return 0;
  return Number((BigInt(principalUnits) * BigInt(bps)) / 10000n);
}

export function evaluateDefaultTrigger(position: CreditPosition, now: Date): DefaultTrigger | null {
  if (position.state === "EXITED") return null;
  const live = withLiveAccrual(position, now);
  if ((live.totalDebtUnits ?? 0) <= 0) return null;
  if (live.loanTerms && Date.parse(live.loanTerms.maturityAt) <= now.getTime()) return "MATURITY";
  if (healthBpsFor(live, now) < liquidationHealthBps()) return "HEALTH";
  return null;
}

export function timelockView(position: CreditPosition, now: Date): TimelockView {
  const blocks = position.recourse?.timelock.csvBlocks ?? csvBlocks();
  const startedAt = position.recourse?.timelock.startedAt;
  if (!startedAt) {
    return {
      csvBlocks: blocks,
      status: "LOCKED",
      path: "TAURUS unilateral CSV exit: after the timelock the vault owner can spend locked collateral without lender cooperation. DrawBound displays this window; it does not hold vault keys or seize collateral.",
    };
  }
  const availableAt = position.recourse?.timelock.availableAt ?? new Date(Date.parse(startedAt) + blocks * BLOCK_MS).toISOString();
  const remainingMs = Math.max(0, Date.parse(availableAt) - now.getTime());
  const blocksRemaining = Math.ceil(remainingMs / BLOCK_MS);
  return {
    csvBlocks: blocks,
    startedAt,
    availableAt,
    blocksRemaining,
    status: remainingMs <= 0 ? "AVAILABLE" : "COUNTDOWN",
    path: "TAURUS unilateral CSV exit: 1008-block CheckSequenceVerify window. After expiry the vault owner can recover collateral unilaterally. Lender recourse is a ledger claim; this server cannot broadcast a seizure.",
  };
}

export function applyDefaultIfNeeded(position: CreditPosition, now: Date): { position: CreditPosition; changed: boolean; reason?: string } {
  if (position.state === "EXITED") return { position, changed: false };
  const live = snapshotAccrual(position, now);
  const trigger = evaluateDefaultTrigger(live, now);
  if (!trigger && live.state !== "DEFAULTED" && live.state !== "LIQUIDATING") {
    return { position: live, changed: JSON.stringify(live) !== JSON.stringify(normalizeCreditPosition(position)) };
  }
  if (!trigger) return { position: live, changed: false };

  const startedAt = live.recourse?.timelock.startedAt ?? now.toISOString();
  const blocks = csvBlocks();
  const availableAt = new Date(Date.parse(startedAt) + blocks * BLOCK_MS).toISOString();
  const penaltyUnits = live.recourse?.penaltyUnits ?? penaltyUnitsFor(live.principalUnits ?? 0);
  const claimUnits = (live.totalDebtUnits ?? 0) + penaltyUnits;
  const recourse: LenderRecourse = {
    trigger,
    triggeredAt: live.recourse?.triggeredAt ?? now.toISOString(),
    claimUnits,
    penaltyUnits,
    settledUnits: live.recourse?.settledUnits ?? 0,
    status: "OPEN",
    penaltyWaived: false,
    timelock: {
      csvBlocks: blocks,
      startedAt,
      availableAt,
    },
  };
  const timelockReady = Date.parse(availableAt) <= now.getTime();
  const nextState = timelockReady ? "LIQUIDATING" : "DEFAULTED";
  const next: CreditPosition = {
    ...live,
    state: nextState,
    recourse,
    exitStatus: live.exitStatus === "EXITED" ? "EXITED" : "LOCKED",
  };
  const changed = next.state !== position.state || !position.recourse;
  return {
    position: next,
    changed,
    reason:
      trigger === "MATURITY"
        ? `Loan matured at ${live.loanTerms?.maturityAt} with ${live.totalDebtUnits} dbSTRC units unpaid`
        : `Loan health ${healthBpsFor(live, now)} bps breached the ${liquidationHealthBps()} bps liquidation threshold`,
  };
}

export interface ProofOfReserves {
  ticker: typeof CREDIT_UNIT_TICKER;
  collateralSats: number;
  collateralBasis?: CreditPosition["collateralBasis"];
  issuedCreditUnits: number;
  principalUnits: number;
  accruedInterestUnits: number;
  outstandingObligationUnits: number;
  outstandingObligationSats: number;
  creditLimitUnits: number;
  ltvBps: number;
  healthBps: number;
  reserveRatioBps: number;
  minHealthBps: number;
  liquidationHealthBps: number;
}

export function proofOfReserves(position: CreditPosition, now: Date): ProofOfReserves {
  const live = withLiveAccrual(position, now);
  const outstanding = live.totalDebtUnits ?? 0;
  const obligationSats = outstanding * collateralSatsPerUnit();
  const healthBps = healthBpsFor(live, now);
  const ltvBps = live.collateralSats > 0 ? Math.floor((obligationSats / live.collateralSats) * 10000) : 0;
  const reserveRatioBps = obligationSats > 0 ? Math.floor((live.collateralSats / obligationSats) * 10000) : 65000;
  return {
    ticker: CREDIT_UNIT_TICKER,
    collateralSats: live.collateralSats,
    collateralBasis: live.collateralBasis,
    issuedCreditUnits: live.issuedCreditUnits ?? live.principalUnits ?? 0,
    principalUnits: live.principalUnits ?? 0,
    accruedInterestUnits: live.accruedInterestUnits ?? 0,
    outstandingObligationUnits: outstanding,
    outstandingObligationSats: obligationSats,
    creditLimitUnits: live.creditLimitUnits,
    ltvBps,
    healthBps,
    reserveRatioBps,
    minHealthBps: live.minHealthBps,
    liquidationHealthBps: liquidationHealthBps(),
  };
}

export interface CreditPresentation {
  position: CreditPosition;
  credit: {
    ticker: typeof CREDIT_UNIT_TICKER;
    terms: LoanTerms | null;
    presets: typeof LOAN_PRESETS;
    schedule: RepaymentScheduleItem[];
    reserves: ProofOfReserves;
    defaultTrigger: DefaultTrigger | null;
    recourse: LenderRecourse | null;
    timelock: TimelockView;
    payoffUnits: number;
  };
}

/** API/UI view: live accrual, schedule, reserves, and timelock — no store write. */
export function presentCredit(position: CreditPosition, now: Date): CreditPresentation {
  const live = withLiveAccrual(position, now);
  const observed = applyDefaultIfNeeded(live, now).position;
  return {
    position: observed,
    credit: {
      ticker: CREDIT_UNIT_TICKER,
      terms: observed.loanTerms ?? null,
      presets: LOAN_PRESETS,
      schedule: repaymentSchedule(observed, now),
      reserves: proofOfReserves(observed, now),
      defaultTrigger: evaluateDefaultTrigger(observed, now),
      recourse: observed.recourse ?? null,
      timelock: timelockView(observed, now),
      payoffUnits: observed.totalDebtUnits ?? observed.debtUnits,
    },
  };
}
