import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit21-lane-a-"));
process.env.LIVE_TACHI_ENABLED = "false";
process.env.PROOF_MODE = "fixture";
delete process.env.HAT_ORACLE_URL;
delete process.env.PROOF_RELAY_PUBLIC_KEYS;

import { POST as connectPost } from "@/app/api/wallet/connect/route";
import { POST as drawPost } from "@/app/api/draw/route";
import { POST as repayPost } from "@/app/api/repay/route";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { clearSessions, SESSION_HEADER } from "@/lib/auth/sessions";
import { clearRateLimits } from "@/lib/security/rate-limit";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";
import { signTransitionRequest } from "@/lib/wallet/transition-builder";
import {
  applyDefaultIfNeeded,
  applyDrawIssuance,
  applyRepayment,
  evaluateDefaultTrigger,
  parseLoanTerms,
  pendingInterestUnits,
  serverLoanTerms,
  snapshotAccrual,
  YEAR_MS,
} from "@/lib/domain/credit";
import { evaluateDraw, maxDrawUnits, MAX_HEALTH_BPS } from "@/lib/domain/covenant";
import { observeAndPresent } from "@/lib/credit-observe";
import { fixtureProof } from "@/lib/proofs/fixtures";
import { setProtocolNow } from "@/lib/domain/clock";
import type { CreditPosition, LoanTerms } from "@/lib/domain/types";
import { getPosition, getTransitionJournal, prepareTransitionJournal, savePosition } from "@/lib/store";

/**
 * Regression tests for the 2026-12-21 audit, Lane A (credit logic):
 * borrower-set terms, polling-erased interest, capped-proof capacity,
 * terms surviving payoff, reconciled-draw terms, stale observe overwrite.
 */

const T0 = new Date("2026-01-01T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function termsAt(openedAt: Date, overrides: Partial<LoanTerms> = {}): LoanTerms {
  return {
    preset: "server",
    interestRateBps: 800,
    termDays: 90,
    scheduleKind: "BULLET",
    openedAt: openedAt.toISOString(),
    maturityAt: new Date(openedAt.getTime() + 90 * DAY_MS).toISOString(),
    dayCount: "ACT/365",
    compounding: "simple",
    ...overrides,
  };
}

function basePosition(overrides: Partial<CreditPosition> = {}): CreditPosition {
  return {
    id: "pos_audit21_lane_a",
    vaultRef: "tb1paudit21lanea",
    collateralSats: 5000,
    debtUnits: 100,
    principalUnits: 100,
    accruedInterestUnits: 0,
    totalDebtUnits: 100,
    issuedCreditUnits: 100,
    creditUnit: "dbSTRC",
    creditLimitUnits: 500,
    minHealthBps: 12500,
    state: "ACTIVE",
    exitStatus: "LOCKED",
    drawCount: 1,
    nonce: 1,
    loanTerms: termsAt(T0),
    lastAccrualAt: T0.toISOString(),
    ...overrides,
  };
}

function req(url: string, init: { method?: string; token?: string; body?: unknown } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.token) headers[SESSION_HEADER] = init.token;
  return new Request(`http://localhost${url}`, {
    method: init.method ?? "POST",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

async function connect(vaultRef: string) {
  const kp = generateSessionKeypair();
  const possession = issuePossessionChallenge(vaultRef, kp.publicKey);
  const res = await connectPost(
    req("/api/wallet/connect", {
      body: {
        vaultRef,
        sessionPublicKey: kp.publicKey,
        possessionNonce: possession.nonce,
        possessionSignature: signCanonical(possession.challenge, kp.privateKey),
      },
    }),
  );
  return { res, json: await res.json(), kp };
}

function signed(
  kp: { privateKey: string },
  positionId: string,
  vaultRef: string,
  action: "DRAW" | "REPAY",
  amount: number,
  nonce: number,
) {
  return { amount, nonce, signature: signTransitionRequest(kp.privateKey, { positionId, vaultRef, action, amount, nonce }) };
}

beforeEach(() => {
  clearSessions();
  clearRateLimits();
  setProtocolNow(null);
  delete process.env.DEFAULT_INTEREST_RATE_BPS;
  delete process.env.DEFAULT_TERM_DAYS;
  delete process.env.DEFAULT_SCHEDULE_KIND;
});
afterEach(() => {
  clearSessions();
  clearRateLimits();
  setProtocolNow(null);
  delete process.env.DEFAULT_INTEREST_RATE_BPS;
  delete process.env.DEFAULT_TERM_DAYS;
  delete process.env.DEFAULT_SCHEDULE_KIND;
});

describe("1. loan terms are server-configured, never borrower-chosen", () => {
  it("parseLoanTerms ignores borrower preset/rate/term/schedule", () => {
    process.env.DEFAULT_INTEREST_RATE_BPS = "1234";
    process.env.DEFAULT_TERM_DAYS = "45";
    process.env.DEFAULT_SCHEDULE_KIND = "INSTALLMENT";
    const terms = parseLoanTerms(
      { preset: "short", interestRateBps: 0, termDays: 3650, scheduleKind: "BULLET" },
      T0,
    );
    expect(terms).toMatchObject({
      preset: "server",
      interestRateBps: 1234,
      termDays: 45,
      scheduleKind: "INSTALLMENT",
    });
    expect(terms.maturityAt).toBe(new Date(T0.getTime() + 45 * DAY_MS).toISOString());
    expect(serverLoanTerms(T0)).toEqual(terms);
  });

  it("draw API ignores 0%/10y borrower terms and discloses server terms", async () => {
    const vault = "tb1paudit21terms01";
    const first = await connect(vault);
    expect(first.res.status).toBe(200);
    // Server terms are disclosed before the first draw.
    expect(first.json.credit.serverTerms).toMatchObject({
      interestRateBps: 800,
      termDays: 90,
      scheduleKind: "BULLET",
    });
    const positionId = first.json.position.id as string;
    const draw = await drawPost(
      req("/api/draw", {
        token: first.json.sessionToken,
        body: {
          ...signed(first.kp, positionId, vault, "DRAW", 100, 0),
          loanPreset: "short",
          interestRateBps: 0,
          termDays: 3650,
          scheduleKind: "INSTALLMENT",
        },
      }),
    );
    const json = await draw.json();
    expect(json.decision).toBe("ALLOW");
    expect(json.position.loanTerms).toMatchObject({
      preset: "server",
      interestRateBps: 800,
      termDays: 90,
      scheduleKind: "BULLET",
    });
    expect(json.credit.terms.interestRateBps).toBe(800);
    expect(json.credit.serverTerms.interestRateBps).toBe(800);
  });
});

describe("2. interest accrual is exact under polling", () => {
  it("daily snapshots for a year equal one-shot accrual exactly", () => {
    let position = basePosition();
    for (let day = 1; day <= 365; day += 1) {
      position = snapshotAccrual(position, new Date(T0.getTime() + day * DAY_MS));
    }
    // 100 units at 8% for exactly one ACT/365 year = 8 units. Flooring each
    // daily snapshot without carrying the remainder used to yield 0.
    expect(position.accruedInterestUnits).toBe(8);
    const oneShot = snapshotAccrual(basePosition(), new Date(T0.getTime() + YEAR_MS));
    expect(position.accruedInterestUnits).toBe(oneShot.accruedInterestUnits);
    expect(position.accrualRemainderNumerator).toBe(oneShot.accrualRemainderNumerator);
  });

  it("hourly snapshots equal one-shot accrual exactly", () => {
    let position = basePosition({ principalUnits: 390, debtUnits: 390, totalDebtUnits: 390 });
    for (let hour = 1; hour <= 24 * 90; hour += 1) {
      position = snapshotAccrual(position, new Date(T0.getTime() + hour * 60 * 60 * 1000));
    }
    const oneShot = snapshotAccrual(
      basePosition({ principalUnits: 390, debtUnits: 390, totalDebtUnits: 390 }),
      new Date(T0.getTime() + 90 * DAY_MS),
    );
    expect(position.accruedInterestUnits).toBe(oneShot.accruedInterestUnits);
    expect(position.accruedInterestUnits).toBeGreaterThan(0);
    expect(position.accrualRemainderNumerator).toBe(oneShot.accrualRemainderNumerator);
  });

  it("observeAndPresent polling presents live interest without persisting the clock", async () => {
    const stored = basePosition({
      id: "pos_audit21_poll",
      vaultRef: "tb1paudit21poll01",
      collateralSats: 500_000,
      creditLimitUnits: 50_000,
      principalUnits: 10_000,
      debtUnits: 10_000,
      totalDebtUnits: 10_000,
      issuedCreditUnits: 10_000,
    });
    await savePosition(stored);
    const day10 = new Date(T0.getTime() + 10 * DAY_MS);
    const first = await observeAndPresent(stored, day10);
    // 10000 * 8% * 10/365 = 21.91 -> 21 whole units presented live.
    expect(first.position.accruedInterestUnits).toBe(21);
    const afterFirst = await getPosition(stored.id);
    expect(afterFirst?.accruedInterestUnits).toBe(0);
    expect(afterFirst?.lastAccrualAt).toBe(T0.toISOString());

    const day20 = new Date(T0.getTime() + 20 * DAY_MS);
    const second = await observeAndPresent(afterFirst!, day20);
    expect(second.position.accruedInterestUnits).toBe(43);
    const afterSecond = await getPosition(stored.id);
    expect(afterSecond?.lastAccrualAt).toBe(T0.toISOString());
    expect(afterSecond?.nonce).toBe(stored.nonce);
  });
});

describe("3. capped proof health does not break capacity or freeze", () => {
  const rich = basePosition({
    id: "pos_demo_01",
    vaultRef: "vault:taurus:signet:drawbound-demo",
    collateralSats: 50_000,
    creditLimitUnits: 5000,
    principalUnits: 10,
    debtUnits: 10,
    totalDebtUnits: 10,
    issuedCreditUnits: 10,
  });

  it("allows drawing to the position-based capacity under a capped proof", () => {
    // True health at 10 units vs 50000 sats is 5,000,000 bps; the proof can
    // only report the 65000 cap. Scaling the cap used to block draws > ~42.
    expect(maxDrawUnits(rich)).toBe(3990);
    const proof = { ...fixtureProof("healthy"), healthBps: MAX_HEALTH_BPS };
    expect(evaluateDraw({ position: rich, proof, requestedAmount: 3990, now: new Date() }).allowed).toBe(true);
    expect(evaluateDraw({ position: rich, proof, requestedAmount: 1000, now: new Date() }).allowed).toBe(true);
  });

  it("over-capacity denial preserves state instead of freezing", () => {
    const proof = { ...fixtureProof("healthy"), healthBps: MAX_HEALTH_BPS };
    const decision = evaluateDraw({ position: rich, proof, requestedAmount: 3991, now: new Date() });
    expect(decision.allowed).toBe(false);
    expect(decision.resultingState).toBe("ACTIVE");
  });

  it("uncapped oracle-scaled denial still applies and preserves state", () => {
    const position = { ...rich, principalUnits: 100, debtUnits: 100, totalDebtUnits: 100 };
    const proof = { ...fixtureProof("healthy"), healthBps: 13000 };
    const decision = evaluateDraw({ position, proof, requestedAmount: 100, now: new Date() });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/Post-draw loan health/);
    expect(decision.resultingState).toBe("ACTIVE");
  });
});

describe("4. terms reset after payoff; re-draw opens a fresh loan", () => {
  it("full payoff clears terms and remainder; next draw gets fresh terms/clock", () => {
    const payoffAt = new Date("2027-06-01T00:00:00.000Z");
    const paid = applyRepayment(basePosition(), 1000, payoffAt);
    expect(paid.position.totalDebtUnits).toBe(0);
    expect(paid.position.state).toBe("REPAID");
    expect(paid.position.loanTerms).toBeUndefined();
    expect(paid.position.accrualRemainderNumerator).toBe(0);

    const redrawn = applyDrawIssuance(paid.position, 50, payoffAt);
    expect(redrawn.loanTerms?.openedAt).toBe(payoffAt.toISOString());
    expect(redrawn.loanTerms?.maturityAt).toBe(new Date(payoffAt.getTime() + 90 * DAY_MS).toISOString());
    expect(redrawn.lastAccrualAt).toBe(payoffAt.toISOString());
    expect(evaluateDefaultTrigger({ ...redrawn, state: "ACTIVE" }, payoffAt)).toBeNull();
    expect(applyDefaultIfNeeded({ ...redrawn, state: "ACTIVE" }, payoffAt).changed).toBe(false);
  });

  it("legacy zero-debt position with matured terms also re-draws fresh", () => {
    const legacy = basePosition({
      principalUnits: 0,
      debtUnits: 0,
      totalDebtUnits: 0,
      state: "REPAID",
      exitStatus: "AVAILABLE",
    });
    const at = new Date("2027-06-01T00:00:00.000Z");
    const redrawn = applyDrawIssuance(legacy, 50, at);
    expect(redrawn.loanTerms?.openedAt).toBe(at.toISOString());
    expect(evaluateDefaultTrigger({ ...redrawn, state: "ACTIVE" }, at)).toBeNull();
  });

  it("API draw -> repay all -> re-draw does not instantly default", async () => {
    const vault = "tb1paudit21redraw01";
    const first = await connect(vault);
    const positionId = first.json.position.id as string;
    const token = first.json.sessionToken;
    const draw = await (await drawPost(req("/api/draw", { token, body: signed(first.kp, positionId, vault, "DRAW", 100, 0) }))).json();
    expect(draw.decision).toBe("ALLOW");
    const repay = await (await repayPost(req("/api/repay", { token, body: signed(first.kp, positionId, vault, "REPAY", 100, 1) }))).json();
    expect(repay.position.state).toBe("REPAID");
    expect(repay.position.loanTerms).toBeUndefined();
    const redraw = await (
      await drawPost(
        req("/api/draw", {
          token,
          body: { ...signed(first.kp, positionId, vault, "DRAW", 50, 2), loanPreset: "short", interestRateBps: 0, termDays: 3650 },
        }),
      )
    ).json();
    expect(redraw.decision).toBe("ALLOW");
    expect(redraw.position.state).toBe("ACTIVE");
    expect(redraw.position.debtUnits).toBe(50);
    expect(redraw.position.loanTerms).toMatchObject({ interestRateBps: 800, termDays: 90 });
    expect(Date.parse(redraw.position.loanTerms.maturityAt)).toBeGreaterThan(Date.now());
  });
});

describe("5. journaled terms survive reconciliation", () => {
  it("journal round-trips loanTerms and issuance applies them with the original clock", async () => {
    const journalTerms = termsAt(T0, { interestRateBps: 10_000, termDays: 365, maturityAt: new Date(T0.getTime() + 365 * DAY_MS).toISOString() });
    const entry = {
      id: "audit21-journal-terms",
      fingerprint: "audit21-journal-terms-fp",
      positionId: "pos_audit21_journal",
      vaultRef: "tb1paudit21journal01",
      action: "DRAW" as const,
      amount: 100,
      nonce: 0,
      loanTerms: journalTerms,
      status: "PENDING" as const,
      createdAt: T0.toISOString(),
      updatedAt: T0.toISOString(),
    };
    expect(await prepareTransitionJournal(entry)).toBeNull();
    const stored = await getTransitionJournal(entry.id);
    expect(stored?.loanTerms).toEqual(journalTerms);

    const zeroDebt = basePosition({
      id: entry.positionId,
      principalUnits: 0,
      debtUnits: 0,
      totalDebtUnits: 0,
      issuedCreditUnits: 0,
      loanTerms: undefined,
      state: "FROZEN",
    });
    const reconcileAt = new Date(T0.getTime() + 10 * DAY_MS);
    const issued = applyDrawIssuance(zeroDebt, 100, reconcileAt, stored!.loanTerms);
    expect(issued.loanTerms).toEqual(journalTerms);
    expect(issued.lastAccrualAt).toBe(T0.toISOString());
    // Interest accrues from the original openedAt, not the reconcile time:
    // 100 units at 100% for 10 days = 2 whole units.
    expect(pendingInterestUnits(issued, reconcileAt)).toBe(2);
  });
});

describe("6. observeAndPresent never overwrites with a stale snapshot", () => {
  it("re-reads under lock: nonce/debt of the fresh record survive a default transition", async () => {
    const fresh = basePosition({
      id: "pos_audit21_stale",
      vaultRef: "tb1paudit21stale01",
      principalUnits: 50,
      debtUnits: 50,
      totalDebtUnits: 50,
      issuedCreditUnits: 50,
      nonce: 7,
      drawCount: 2,
    });
    await savePosition(fresh);
    const stale: CreditPosition = {
      ...fresh,
      principalUnits: 0,
      debtUnits: 0,
      totalDebtUnits: 0,
      issuedCreditUnits: 0,
      nonce: 0,
      drawCount: 0,
    };
    const afterMaturity = new Date(T0.getTime() + 200 * DAY_MS);
    const presented = await observeAndPresent(stale, afterMaturity);
    expect(presented.position.nonce).toBe(7);
    expect(presented.position.principalUnits).toBe(50);
    expect(presented.position.state).toBe("DEFAULTED");

    const stored = await getPosition(fresh.id);
    expect(stored?.nonce).toBe(7);
    expect(stored?.principalUnits).toBe(50);
    expect(stored?.state).toBe("DEFAULTED");
    expect(stored?.drawCount).toBe(2);
  });
});
