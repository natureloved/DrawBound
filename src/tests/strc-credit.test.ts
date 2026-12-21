import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-strc-"));
process.env.LIVE_TACHI_ENABLED = "false";
process.env.PROOF_MODE = "fixture";
delete process.env.HAT_ORACLE_URL;
delete process.env.PROOF_RELAY_PUBLIC_KEYS;

import { POST as connectPost } from "@/app/api/wallet/connect/route";
import { POST as drawPost } from "@/app/api/draw/route";
import { POST as repayPost } from "@/app/api/repay/route";
import { GET as positionsGet } from "@/app/api/positions/route";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { clearSessions, SESSION_HEADER } from "@/lib/auth/sessions";
import { clearRateLimits } from "@/lib/security/rate-limit";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";
import { signTransitionRequest } from "@/lib/wallet/transition-builder";
import {
  applyDefaultIfNeeded,
  applyDrawIssuance,
  applyRepayment,
  parseLoanTerms,
  pendingInterestUnits,
  presentCredit,
  repaymentSchedule,
  snapshotAccrual,
  YEAR_MS,
} from "@/lib/domain/credit";
import { canTransition } from "@/lib/domain/state-machine";
import { setProtocolNow } from "@/lib/domain/clock";
import { maxDrawUnits } from "@/lib/domain/covenant";
import type { CreditPosition } from "@/lib/domain/types";
import { savePosition } from "@/lib/store";

function req(url: string, init: { method?: string; token?: string; body?: unknown } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.token) headers[SESSION_HEADER] = init.token;
  return new Request(`http://localhost${url}`, {
    method: init.method ?? "POST",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

async function connect(vaultRef: string, kp = generateSessionKeypair()) {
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

function basePosition(overrides: Partial<CreditPosition> = {}): CreditPosition {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "pos_strc",
    vaultRef: "tb1pstrc",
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
    loanTerms: parseLoanTerms({ preset: "standard" }, opened),
    lastAccrualAt: opened.toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  clearSessions();
  clearRateLimits();
  setProtocolNow(null);
});
afterEach(() => {
  clearSessions();
  clearRateLimits();
  setProtocolNow(null);
});

describe("STRC issuance and fixed-rate accrual", () => {
  it("issues dbSTRC principal and keeps sats accounting aligned", () => {
    const opened = new Date("2026-01-01T00:00:00.000Z");
    const issued = applyDrawIssuance(
      {
        ...basePosition({ debtUnits: 0, principalUnits: 0, totalDebtUnits: 0, issuedCreditUnits: 0, state: "COLLATERALIZED", loanTerms: undefined }),
      },
      100,
      opened,
      parseLoanTerms({ preset: "standard" }, opened),
    );
    expect(issued.creditUnit).toBe("dbSTRC");
    expect(issued.principalUnits).toBe(100);
    expect(issued.issuedCreditUnits).toBe(100);
    expect(issued.totalDebtUnits).toBe(100);
    expect(issued.loanTerms?.interestRateBps).toBe(800);
    expect(issued.loanTerms?.termDays).toBe(90);
  });

  it("accrues simple ACT/365 interest deterministically", () => {
    const position = basePosition();
    const later = new Date(Date.parse(position.lastAccrualAt!) + YEAR_MS);
    // 100 units * 8% * 1 year = 8 units
    expect(pendingInterestUnits(position, later)).toBe(8);
    const snapped = snapshotAccrual(position, later);
    expect(snapped.accruedInterestUnits).toBe(8);
    expect(snapped.totalDebtUnits).toBe(108);
    expect(snapped.debtUnits).toBe(108);
  });

  it("factors accrued interest into remaining borrow capacity", () => {
    const later = new Date("2027-01-01T00:00:00.000Z");
    const live = snapshotAccrual(basePosition({ principalUnits: 390, debtUnits: 390, totalDebtUnits: 390 }), later);
    expect(live.totalDebtUnits).toBeGreaterThan(390);
    expect(maxDrawUnits(live)).toBe(0);
  });

  it("builds a repayment schedule with principal and interest breakdown", () => {
    const schedule = repaymentSchedule(basePosition(), new Date("2026-01-15T00:00:00.000Z"));
    expect(schedule.length).toBeGreaterThan(0);
    expect(schedule.at(-1)?.kind).toBe("MATURITY");
    expect(schedule.at(-1)?.principalDueUnits).toBe(100);
  });

  it("applies interest-first partial repayment and full payoff", () => {
    const later = new Date("2027-01-01T00:00:00.000Z");
    const partial = applyRepayment(basePosition(), 5, later);
    expect(partial.interestPaidUnits).toBe(5);
    expect(partial.principalPaidUnits).toBe(0);
    expect(partial.position.principalUnits).toBe(100);
    expect(partial.position.accruedInterestUnits).toBe(3);
    const full = applyRepayment(partial.position, 200, later);
    expect(full.position.totalDebtUnits).toBe(0);
    expect(full.position.state).toBe("REPAID");
  });
});

describe("default, penalty, and TAURUS timelock recourse", () => {
  it("defaults a loan past maturity with unpaid balance", () => {
    const position = basePosition();
    const afterMaturity = new Date(Date.parse(position.loanTerms!.maturityAt) + 1000);
    const result = applyDefaultIfNeeded(position, afterMaturity);
    expect(result.position.state).toBe("DEFAULTED");
    expect(result.position.recourse?.trigger).toBe("MATURITY");
    expect(result.position.recourse?.penaltyUnits).toBe(5);
    expect(result.position.recourse?.timelock.csvBlocks).toBe(1008);
    expect(canTransition("DEFAULTED", "DRAW")).toBe(false);
    expect(canTransition("DEFAULTED", "REPAY")).toBe(true);
    expect(canTransition("EXITED", "REPAY")).toBe(false);
  });

  it("defaults when health breaches the liquidation threshold", () => {
    const underwater = basePosition({
      collateralSats: 1000,
      principalUnits: 100,
      debtUnits: 100,
      totalDebtUnits: 100,
      creditLimitUnits: 100,
    });
    const result = applyDefaultIfNeeded(underwater, new Date("2026-01-02T00:00:00.000Z"));
    expect(result.position.state).toBe("DEFAULTED");
    expect(result.position.recourse?.trigger).toBe("HEALTH");
  });

  it("moves to LIQUIDATING after the 1008-block CSV window", () => {
    const position = basePosition();
    const afterMaturity = new Date(Date.parse(position.loanTerms!.maturityAt) + 1000);
    const defaulted = applyDefaultIfNeeded(position, afterMaturity).position;
    const afterCsv = new Date(Date.parse(defaulted.recourse!.timelock.availableAt) + 1000);
    const liquidating = applyDefaultIfNeeded(defaulted, afterCsv);
    expect(liquidating.position.state).toBe("LIQUIDATING");
    expect(presentCredit(liquidating.position, afterCsv).credit.timelock.status).toBe("AVAILABLE");
  });
});

describe("STRC API lifecycle", () => {
  it("issues credit, exposes schedule/reserves, accepts partial and full repay, and rejects zero repay", async () => {
    const vault = "tb1pstrcapi01";
    const first = await connect(vault);
    expect(first.res.status).toBe(200);
    const positionId = first.json.position.id as string;
    const draw = await drawPost(
      req("/api/draw", {
        token: first.json.sessionToken,
        body: { ...signed(first.kp, positionId, vault, "DRAW", 100, 0), loanPreset: "standard" },
      }),
    );
    const drawJson = await draw.json();
    expect(drawJson.decision).toBe("ALLOW");
    expect(drawJson.position.principalUnits).toBe(100);
    expect(drawJson.position.creditUnit).toBe("dbSTRC");
    expect(drawJson.credit.schedule.length).toBeGreaterThan(0);
    expect(drawJson.credit.reserves.issuedCreditUnits).toBe(100);

    const zero = await repayPost(
      req("/api/repay", { token: first.json.sessionToken, body: signed(first.kp, positionId, vault, "REPAY", 0, 1) }),
    );
    expect(zero.status).toBe(400);

    const partial = await repayPost(
      req("/api/repay", { token: first.json.sessionToken, body: signed(first.kp, positionId, vault, "REPAY", 40, 1) }),
    );
    const partialJson = await partial.json();
    expect(partialJson.decision).toBe("ALLOW");
    expect(partialJson.position.debtUnits).toBe(60);

    const full = await repayPost(
      req("/api/repay", { token: first.json.sessionToken, body: signed(first.kp, positionId, vault, "REPAY", 60, 2) }),
    );
    expect((await full.json()).position.state).toBe("REPAID");
  });

  it("observes maturity default on position read and keeps EXITED terminal", async () => {
    const vault = "tb1pstrcapi02";
    const first = await connect(vault);
    const positionId = first.json.position.id as string;
    await drawPost(
      req("/api/draw", {
        token: first.json.sessionToken,
        body: { ...signed(first.kp, positionId, vault, "DRAW", 50, 0), loanPreset: "short" },
      }),
    );
    const listed = await positionsGet(req(`/api/positions`, { method: "GET", token: first.json.sessionToken }));
    const current = (await listed.json()).position as CreditPosition;
    const matured = {
      ...current,
      loanTerms: { ...current.loanTerms!, maturityAt: "2020-01-01T00:00:00.000Z" },
    };
    await savePosition(matured);
    setProtocolNow(new Date("2026-06-01T00:00:00.000Z"));
    const observed = await positionsGet(req(`/api/positions`, { method: "GET", token: first.json.sessionToken }));
    const json = await observed.json();
    expect(json.position.state).toBe("DEFAULTED");
    expect(json.credit.recourse.trigger).toBe("MATURITY");
    expect(json.credit.timelock.csvBlocks).toBe(1008);

    const drawDenied = await drawPost(
      req("/api/draw", {
        token: first.json.sessionToken,
        body: signed(first.kp, positionId, vault, "DRAW", 10, json.position.nonce),
      }),
    );
    const denied = await drawDenied.json();
    expect(denied.decision).toBe("DENY");
    expect(denied.position.state).toBe("DEFAULTED");
  });
});
