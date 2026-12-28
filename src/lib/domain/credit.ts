import { env } from "../config/env";
import { collateralSatsPerUnit, MAX_HEALTH_BPS } from "./covenant";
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

/** Installment and interest-checkpoint length. */
const PERIOD_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Days after a due date before a missed installment becomes a default. */
export const INSTALLMENT_GRACE_DAYS = 7;

/** Bitcoin target spacing used only to estimate the CSV window in wall time. */
export const BLOCK_MS = 10 * 60 * 1000;

/**
 * Historical preset shapes, retained for display/back-compat only. They are
 * NOT borrower-selectable: new loans always take serverLoanTerms().
 */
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

/**
 * Operator-configured terms for a new loan, from env
 * (DEFAULT_INTEREST_RATE_BPS / DEFAULT_TERM_DAYS / DEFAULT_SCHEDULE_KIND).
 * This is the ONLY source of loan terms: a borrower draw request cannot
 * choose its own rate, maturity, schedule, or preset. (Previously the draw
 * body could lock 0% for 3650 days on first draw.)
 */
export function serverLoanTerms(openedAt: Date): LoanTerms {
  return lockTerms(
    {
      preset: "server",
      interestRateBps: env.defaultInterestRateBps(),
      termDays: env.defaultTermDays(),
      scheduleKind: env.defaultScheduleKind(),
    },
    openedAt,
  );
}

export function defaultLoanTerms(openedAt: Date): LoanTerms {
  return serverLoanTerms(openedAt);
}

/** Server terms as disclosed to clients before a loan is opened. */
export interface ServerLoanTermsDisclosure {
  preset: "server";
  interestRateBps: number;
  termDays: number;
  scheduleKind: ScheduleKind;
}

export function serverTermsDisclosure(): ServerLoanTermsDisclosure {
  return {
    preset: "server",
    interestRateBps: env.defaultInterestRateBps(),
    termDays: env.defaultTermDays(),
    scheduleKind: env.defaultScheduleKind(),
  };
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
 * Terms for a new loan. Borrower-supplied input is IGNORED (not rejected, so
 * existing clients that still send loanPreset/rate/term fields keep working)
 * and the operator-configured server terms apply; the applied terms are
 * disclosed in the draw response position/credit. Kept under the old name
 * for call-site compatibility.
 */
export function parseLoanTerms(_input: LoanTermsInput | undefined, openedAt: Date): LoanTerms {
  return serverLoanTerms(openedAt);
}

/** Structural check for terms read back from storage (e.g. the journal). */
export function isValidLoanTerms(value: unknown): value is LoanTerms {
  if (typeof value !== "object" || value === null) return false;
  const terms = value as Partial<LoanTerms>;
  return (
    typeof terms.preset === "string" &&
    Number.isInteger(terms.interestRateBps) &&
    terms.interestRateBps! >= 0 &&
    terms.interestRateBps! <= 10_000 &&
    Number.isInteger(terms.termDays) &&
    terms.termDays! >= 1 &&
    terms.termDays! <= 3650 &&
    (terms.scheduleKind === "BULLET" || terms.scheduleKind === "INSTALLMENT") &&
    typeof terms.openedAt === "string" &&
    Number.isFinite(Date.parse(terms.openedAt)) &&
    typeof terms.maturityAt === "string" &&
    Number.isFinite(Date.parse(terms.maturityAt)) &&
    Date.parse(terms.maturityAt) > Date.parse(terms.openedAt) &&
    terms.dayCount === "ACT/365" &&
    terms.compounding === "simple"
  );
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
  const accrualRemainderNumerator =
    Number.isInteger(position.accrualRemainderNumerator) &&
    position.accrualRemainderNumerator! >= 0 &&
    BigInt(position.accrualRemainderNumerator!) < ACCRUAL_DENOMINATOR
      ? position.accrualRemainderNumerator!
      : 0;
  return {
    ...position,
    accrualRemainderNumerator,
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

/** Denominator of the accrual fraction: one whole interest unit. */
const ACCRUAL_DENOMINATOR = 10000n * BigInt(YEAR_MS);

interface AccrualMath {
  /** Whole interest units earned since the anchor, including carried remainder. */
  pendingUnits: number;
  /** Sub-unit remainder to carry forward (exact; nothing is floored away). */
  remainderNumerator: number;
  /** Anchor the snapshot may advance to (never backwards). */
  anchorMs: number;
}

/**
 * Exact simple-interest math since lastAccrualAt, Actual/365, never
 * compounding. The fractional remainder is carried in
 * accrualRemainderNumerator instead of being floored away when the clock
 * advances: previously snapshotAccrual floored pending interest AND moved
 * lastAccrualAt to now, and GET /api/positions persisted that snapshot, so
 * polling faster than one whole unit of interest accrued erased interest
 * forever. With the remainder carried, snapshot-then-continue equals
 * accruing over the whole period in one step, exactly.
 */
function accrualMath(position: CreditPosition, now: Date): AccrualMath {
  const normalized = normalizeCreditPosition(position);
  const carried = BigInt(normalized.accrualRemainderNumerator ?? 0);
  const last = Date.parse(normalized.lastAccrualAt ?? normalized.loanTerms?.openedAt ?? "");
  const anchorMs = Number.isFinite(last) ? Math.max(last, now.getTime()) : now.getTime();
  const principal = normalized.principalUnits ?? 0;
  const rate = normalized.loanTerms?.interestRateBps ?? 0;
  if (principal <= 0 || rate <= 0 || !Number.isFinite(last)) {
    return { pendingUnits: 0, remainderNumerator: Number(carried), anchorMs };
  }
  const elapsed = Math.max(0, now.getTime() - last);
  const numerator = carried + BigInt(principal) * BigInt(rate) * BigInt(elapsed);
  const units = numerator / ACCRUAL_DENOMINATOR;
  return {
    pendingUnits: units > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(units),
    remainderNumerator: Number(numerator % ACCRUAL_DENOMINATOR),
    anchorMs,
  };
}

/** Whole interest units accrued since lastAccrualAt (remainder included). */
export function pendingInterestUnits(position: CreditPosition, now: Date): number {
  return accrualMath(position, now).pendingUnits;
}

/**
 * Snapshot pending interest onto the position and advance the accrual
 * clock. Lossless: the sub-unit remainder is persisted alongside, so a
 * later snapshot continues exactly where this one stopped.
 */
export function snapshotAccrual(position: CreditPosition, now: Date): CreditPosition {
  const normalized = normalizeCreditPosition(position);
  const math = accrualMath(normalized, now);
  const accruedInterestUnits = (normalized.accruedInterestUnits ?? 0) + math.pendingUnits;
  const principalUnits = normalized.principalUnits ?? 0;
  const totalDebtUnits = principalUnits + accruedInterestUnits;
  return {
    ...normalized,
    accruedInterestUnits,
    accrualRemainderNumerator: math.remainderNumerator,
    totalDebtUnits,
    debtUnits: totalDebtUnits,
    lastAccrualAt: new Date(math.anchorMs).toISOString(),
  };
}

/**
 * Live view: stored snapshot plus interest accrued since lastAccrualAt.
 * Returns a snapshot-equivalent position (anchor advanced, remainder
 * carried) without writing to the store, so feeding the view back into
 * snapshotAccrual/applyDefaultIfNeeded at the same instant is idempotent
 * instead of double-counting pending interest.
 */
export function withLiveAccrual(position: CreditPosition, now: Date): CreditPosition {
  return snapshotAccrual(position, now);
}

export function applyDrawIssuance(
  position: CreditPosition,
  amount: number,
  now: Date,
  terms?: LoanTerms,
): CreditPosition {
  const snapped = snapshotAccrual(position, now);
  // A draw against zero outstanding debt opens a NEW loan cycle: it takes
  // fresh server terms (or the journaled terms passed in on reconciliation)
  // and a fresh accrual clock, never the previous loan's terms. Previously
  // terms were locked forever, so re-drawing after payoff inherited an
  // already-matured loan and defaulted instantly. Additional draws against
  // outstanding debt keep the locked terms of the open loan.
  const freshCycle = (snapped.totalDebtUnits ?? snapped.debtUnits) === 0;
  const loanTerms = freshCycle
    ? (terms ?? serverLoanTerms(now))
    : (snapped.loanTerms ?? terms ?? serverLoanTerms(now));
  const principalUnits = (snapped.principalUnits ?? 0) + amount;
  const accruedInterestUnits = snapped.accruedInterestUnits ?? 0;
  const totalDebtUnits = principalUnits + accruedInterestUnits;
  // Each draw restarts the plan over the periods still ahead, so new
  // principal is never treated as already overdue.
  const installmentPlan =
    loanTerms.scheduleKind === "INSTALLMENT"
      ? {
          baseUnits: principalUnits,
          fromPeriod: Math.min(
            periodsOf(loanTerms) - 1,
            Math.max(0, Math.floor((now.getTime() - Date.parse(loanTerms.openedAt)) / (PERIOD_DAYS * DAY_MS))),
          ),
        }
      : undefined;
  return {
    ...snapped,
    loanTerms,
    installmentPlan,
    // A settled recourse from a previous cycle must not leak its timelock
    // or penalty into the new loan.
    recourse: freshCycle ? undefined : snapped.recourse,
    accrualRemainderNumerator: freshCycle ? 0 : snapped.accrualRemainderNumerator,
    principalUnits,
    accruedInterestUnits,
    totalDebtUnits,
    issuedCreditUnits: (snapped.issuedCreditUnits ?? 0) + amount,
    debtUnits: totalDebtUnits,
    // Fresh cycle accrues from the terms' openedAt (on reconciliation that
    // is the original broadcast time, not the reconcile time); an
    // additional draw accrues from the snapshot anchor.
    lastAccrualAt: freshCycle ? loanTerms.openedAt : snapped.lastAccrualAt,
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
 * was in default, marks lender recourse SETTLED with the penalty waived
 * and clears the loan terms so a later draw starts a fresh cycle.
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
      // Full payoff closes the loan cycle: terms and the sub-unit accrual
      // remainder are cleared so the next draw opens fresh server terms
      // with a fresh clock instead of inheriting a matured loan. A partial
      // repayment keeps terms, anchor, and remainder untouched.
      loanTerms: cured ? undefined : snapped.loanTerms,
      installmentPlan: cured ? undefined : snapped.installmentPlan,
      accrualRemainderNumerator: cured ? 0 : snapped.accrualRemainderNumerator,
      lastAccrualAt: cured ? now.toISOString() : snapped.lastAccrualAt,
      recourse,
      state: cured ? "REPAID" : snapped.state,
      exitStatus: cured ? "AVAILABLE" : snapped.exitStatus,
    },
  };
}

function periodsOf(terms: LoanTerms): number {
  return Math.max(1, Math.ceil(terms.termDays / PERIOD_DAYS));
}

/** Plan in force; loans stored before plans existed start one from today's principal. */
function installmentPlanOf(position: CreditPosition): { baseUnits: number; fromPeriod: number } | null {
  if (position.loanTerms?.scheduleKind !== "INSTALLMENT") return null;
  return position.installmentPlan ?? { baseUnits: position.principalUnits ?? 0, fromPeriod: 0 };
}

/**
 * Principal that should have been repaid by now but was not, after the
 * grace period. Loans without a recorded plan are never defaulted here:
 * their original principal is unknown.
 */
export function installmentArrearsUnits(position: CreditPosition, now: Date): number {
  const terms = position.loanTerms;
  const plan = position.installmentPlan;
  if (!terms || !plan || terms.scheduleKind !== "INSTALLMENT") return 0;
  const months = periodsOf(terms);
  const elapsedDays = (now.getTime() - Date.parse(terms.openedAt)) / DAY_MS - INSTALLMENT_GRACE_DAYS;
  const due = Math.min(months - 1, Math.floor(elapsedDays / PERIOD_DAYS)) - plan.fromPeriod;
  if (due <= 0) return 0;
  const required = Math.floor(plan.baseUnits / (months - plan.fromPeriod)) * due;
  const repaid = plan.baseUnits - (position.principalUnits ?? 0);
  return Math.max(0, required - repaid);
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
 * Installment loans follow the plan set at the last draw, oldest part first.
 */
export function repaymentSchedule(position: CreditPosition, now: Date): RepaymentScheduleItem[] {
  const live = withLiveAccrual(position, now);
  const terms = live.loanTerms;
  if (!terms || (live.principalUnits ?? 0) + (live.accruedInterestUnits ?? 0) === 0) return [];
  const items: RepaymentScheduleItem[] = [];
  const opened = terms.openedAt;
  const months = periodsOf(terms);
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

  const plan = installmentPlanOf(live)!;
  const parts = months - plan.fromPeriod;
  // Principal already repaid is credited to the oldest installments first.
  let credit = Math.max(0, plan.baseUnits - (live.principalUnits ?? 0));
  let outstandingPrincipal = live.principalUnits ?? 0;
  let interestCarried = live.accruedInterestUnits ?? 0;
  for (let i = plan.fromPeriod + 1; i <= months; i += 1) {
    const dueAt = i === months ? terms.maturityAt : addDays(opened, i * PERIOD_DAYS);
    const planned = i === months
      ? plan.baseUnits - Math.floor(plan.baseUnits / parts) * (parts - 1)
      : Math.floor(plan.baseUnits / parts);
    const covered = Math.min(credit, planned);
    credit -= covered;
    const principalDueUnits = planned - covered;
    const past = Date.parse(dueAt) <= now.getTime();
    const paid = planned > 0 && principalDueUnits === 0;
    // Accrued interest is owed with the first unpaid installment; later rows
    // are estimates on the principal that would still be outstanding.
    const interestDueUnits = paid
      ? 0
      : interestCarried + (past ? 0 : interestForPeriod(outstandingPrincipal, terms.interestRateBps, PERIOD_DAYS));
    if (!paid) interestCarried = 0;
    outstandingPrincipal -= principalDueUnits;
    items.push({
      index: i,
      kind: "INSTALLMENT",
      dueAt,
      principalDueUnits,
      interestDueUnits,
      totalDueUnits: principalDueUnits + interestDueUnits,
      status: paid ? "PAID" : past ? "DUE" : "SCHEDULED",
    });
  }
  return items;
}

export function healthBpsFor(position: CreditPosition, now: Date): number {
  const live = withLiveAccrual(position, now);
  const obligationSats = (live.totalDebtUnits ?? live.debtUnits) * collateralSatsPerUnit();
  if (live.collateralSats <= 0) return 0;
  if (obligationSats <= 0) return MAX_HEALTH_BPS;
  return Math.min(MAX_HEALTH_BPS, Math.floor((live.collateralSats / obligationSats) * 10000));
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
  if (installmentArrearsUnits(live, now) > 0) return "MISSED_PAYMENT";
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
  if (!trigger) {
    // Accrual alone is not a state change worth persisting: the live view
    // already shows it, and writing the advanced clock back on every read
    // is what let polling erase fractional interest. Only a default
    // transition (below) reports changed=true.
    return { position: live, changed: false };
  }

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
  const changed =
    next.state !== position.state || !position.recourse || position.recourse.status !== "OPEN";
  return {
    position: next,
    changed,
    reason:
      trigger === "MATURITY"
        ? `Loan matured at ${live.loanTerms?.maturityAt} with ${live.totalDebtUnits} dbSTRC units unpaid`
        : trigger === "MISSED_PAYMENT"
          ? `Installments are ${installmentArrearsUnits(live, now)} dbSTRC units behind after the ${INSTALLMENT_GRACE_DAYS}-day grace period`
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
  const reserveRatioBps = obligationSats > 0 ? Math.min(MAX_HEALTH_BPS, Math.floor((live.collateralSats / obligationSats) * 10000)) : MAX_HEALTH_BPS;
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
    /** Operator terms a new draw would lock; disclosed before first draw. */
    serverTerms: ServerLoanTermsDisclosure;
    /** @deprecated Historical preset shapes; not borrower-selectable. */
    presets: typeof LOAN_PRESETS;
    schedule: RepaymentScheduleItem[];
    reserves: ProofOfReserves;
    defaultTrigger: DefaultTrigger | null;
    recourse: LenderRecourse | null;
    timelock: TimelockView;
    payoffUnits: number;
  };
}

/** API/UI view: live accrual, schedule, reserves, and timelock, no store write. */
export function presentCredit(position: CreditPosition, now: Date): CreditPresentation {
  const live = withLiveAccrual(position, now);
  const observed = applyDefaultIfNeeded(live, now).position;
  return {
    position: observed,
    credit: {
      ticker: CREDIT_UNIT_TICKER,
      terms: observed.loanTerms ?? null,
      serverTerms: serverTermsDisclosure(),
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
