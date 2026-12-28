import { describe, expect, it } from "vitest";
import { evaluateDraw } from "@/lib/domain/covenant";
import {
  applyDefaultIfNeeded,
  applyDrawIssuance,
  applyRepayment,
  evaluateDefaultTrigger,
  repaymentSchedule,
  serverLoanTerms,
} from "@/lib/domain/credit";
import type { CreditPosition, LoanHealthProof, LoanTerms } from "@/lib/domain/types";

const T0 = new Date("2026-01-01T00:00:00.000Z");
const day = (n: number) => new Date(T0.getTime() + n * 86_400_000);

const base: CreditPosition = {
  id: "p", vaultRef: "v", collateralSats: 5000, debtUnits: 0, principalUnits: 0, accruedInterestUnits: 0,
  totalDebtUnits: 0, creditLimitUnits: 500, minHealthBps: 12500, state: "COLLATERALIZED",
  exitStatus: "LOCKED", drawCount: 0, nonce: 0,
};
const proof = {
  verification: "VERIFIED", positionId: "p", collateralRef: "v", network: "signet",
  covenantVersion: "drawbound-v1", expiresAt: day(1).toISOString(), healthBps: 65000,
} as LoanHealthProof;
const draw = (requestedAmount: number, position = base, p = proof) =>
  evaluateDraw({ position, proof: p, requestedAmount, expectedNonce: position.nonce, now: T0, expectedNetwork: "signet" });

describe("a refused draw does not freeze a healthy vault", () => {
  it.each([401, 500, 501, 999_999])("refuses %i units and keeps the state", (amount) => {
    expect(draw(amount)).toMatchObject({ allowed: false, resultingState: "COLLATERALIZED" });
  });
  it("still allows the exact maximum", () => {
    expect(draw(400).allowed).toBe(true);
  });
  it("keeps the state on a stale proof", () => {
    const stale = { ...proof, expiresAt: day(-1).toISOString() };
    expect(draw(10, base, stale).resultingState).toBe("COLLATERALIZED");
  });
  it("still freezes an indebted position whose health is below the floor", () => {
    const indebted: CreditPosition = { ...base, state: "ACTIVE", debtUnits: 420, principalUnits: 420, totalDebtUnits: 420 };
    expect(draw(10, indebted, { ...proof, healthBps: 11900 }).resultingState).toBe("FROZEN");
  });
});

describe("missed installments default", () => {
  const terms: LoanTerms = {
    ...serverLoanTerms(T0), termDays: 180, scheduleKind: "INSTALLMENT", maturityAt: day(180).toISOString(),
  };
  const loan = { ...applyDrawIssuance(base, 300, T0, terms), state: "ACTIVE" as const };

  it("waits for the grace period, then defaults", () => {
    expect(evaluateDefaultTrigger(loan, day(36))).toBeNull();
    expect(evaluateDefaultTrigger(loan, day(38))).toBe("MISSED_PAYMENT");
    expect(applyDefaultIfNeeded(loan, day(38)).position.state).toBe("DEFAULTED");
  });
  it("stays current when installments are paid, and shows them as PAID", () => {
    const paid = applyRepayment(loan, 52, day(30)).position;
    expect(paid.principalUnits).toBeLessThanOrEqual(250);
    expect(evaluateDefaultTrigger(paid, day(60))).toBeNull();
    const schedule = repaymentSchedule(paid, day(31));
    expect(schedule[0].status).toBe("PAID");
    expect(schedule.reduce((sum, row) => sum + row.principalDueUnits, 0)).toBe(paid.principalUnits);
    expect(evaluateDefaultTrigger(paid, day(68))).toBe("MISSED_PAYMENT");
  });
  it("does not treat a later draw as already overdue", () => {
    const paid = applyRepayment(loan, 52, day(30)).position;
    const more = applyDrawIssuance(paid, 100, day(40));
    expect(evaluateDefaultTrigger(more, day(41))).toBeNull();
    expect(repaymentSchedule(more, day(41)).reduce((sum, row) => sum + row.principalDueUnits, 0)).toBe(more.principalUnits);
  });
  it("leaves bullet loans alone until maturity", () => {
    const bullet = applyDrawIssuance(base, 300, T0, serverLoanTerms(T0));
    expect(evaluateDefaultTrigger(bullet, day(89))).toBeNull();
    expect(evaluateDefaultTrigger(bullet, day(91))).toBe("MATURITY");
  });
});
