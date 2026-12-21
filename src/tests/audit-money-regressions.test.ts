import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateDraw, maxDrawUnits, postDrawHealthBps } from "@/lib/domain/covenant";
import { fixtureProof } from "@/lib/proofs/fixtures";
import { parseDecodedTx, parseLockedVtxos, verifyDecodedTransition } from "@/lib/tachi/signet";
import { LiveTachiAdapter } from "@/lib/tachi/live-adapter";
import { isTachiLiveError } from "@/lib/tachi/errors";
import { resetNetworkAttestationCache } from "@/lib/tachi/signet";
import type { LiveChainClient } from "@/lib/tachi/live-client";
import type { CreditPosition } from "@/lib/domain/types";

/**
 * Regression tests for the money/state audit lane: post-draw health,
 * principal recipients, state-machine enforcement, locked-VTXO input
 * binding, ambiguous-broadcast journaling and pending reconciliation.
 */

const VAULT = "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3";
const SIGNER = "11".repeat(32);
const LENDER = "33".repeat(32);
const THIRD_PARTY = "44".repeat(32);
const INPUT_VTXO = "22".repeat(32);
const LOCKED_VTXO = "55".repeat(32);
const REAL_TX_HEX = `02000000000101${"ab".repeat(80)}`;

const position: CreditPosition = {
  id: "pos_demo_01",
  vaultRef: "vault:taurus:signet:drawbound-demo",
  collateralSats: 5000,
  debtUnits: 0,
  creditLimitUnits: 500,
  minHealthBps: 12500,
  state: "COLLATERALIZED",
  exitStatus: "LOCKED",
  drawCount: 0,
  nonce: 0,
};
const now = new Date();

describe("post-draw health covenant", () => {
  it("caps the draw at the health floor, not the nominal credit limit", () => {
    // 5000 sats collateral, 10 sats/unit, 125% floor: max debt 400 units.
    // The old gate allowed 500 (100% LTV) because it only checked the
    // pre-draw proof health and the credit limit.
    expect(maxDrawUnits(position)).toBe(400);
    expect(postDrawHealthBps(position, 500)).toBe(10000);
    expect(postDrawHealthBps(position, 400)).toBe(12500);

    const full = evaluateDraw({ position, proof: fixtureProof("healthy"), requestedAmount: 500, now });
    expect(full.allowed).toBe(false);
    expect(full.reason).toMatch(/maximum draw of 400/);

    expect(evaluateDraw({ position, proof: fixtureProof("healthy"), requestedAmount: 401, now }).allowed).toBe(false);
    expect(evaluateDraw({ position, proof: fixtureProof("healthy"), requestedAmount: 400, now }).allowed).toBe(true);
  });

  it("evaluates post-draw debt on top of existing debt", () => {
    const drawn = { ...position, debtUnits: 300, state: "ACTIVE" as const };
    // Derived health at 300 units debt: 5000 / 3000 = 16666 bps.
    const proof = { ...fixtureProof("healthy"), healthBps: 16666 };
    expect(maxDrawUnits(drawn)).toBe(100);
    expect(evaluateDraw({ position: drawn, proof, requestedAmount: 100, now }).allowed).toBe(true);
    expect(evaluateDraw({ position: drawn, proof, requestedAmount: 101, now }).allowed).toBe(false);
  });

  it("scales proof health by post-draw debt when the oracle values collateral differently", () => {
    const rich = { ...position, collateralSats: 50000, creditLimitUnits: 5000, debtUnits: 100, state: "ACTIVE" as const };
    const proof = { ...fixtureProof("healthy"), healthBps: 13000 };
    // Position-based cap is huge, but proof-implied health after doubling
    // debt is 6500 bps, below the 12500 floor.
    const decision = evaluateDraw({ position: rich, proof, requestedAmount: 100, now });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/Post-draw loan health/);
  });
});

describe("state machine enforcement at the draw gate", () => {
  it.each(["FROZEN", "EMPTY", "UNLOCKABLE"] as const)("denies DRAW from %s and preserves the state", (state) => {
    const decision = evaluateDraw({
      position: { ...position, state },
      proof: fixtureProof("healthy"),
      requestedAmount: 100,
      now,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/does not permit DRAW/);
    expect(decision.resultingState).toBe(state);
  });

  it("still allows DRAW from drawable states", () => {
    for (const state of ["COLLATERALIZED", "CREDIT_OPEN", "ACTIVE", "REPAID"] as const) {
      const decision = evaluateDraw({
        position: { ...position, state },
        proof: fixtureProof("healthy"),
        requestedAmount: 100,
        now,
      });
      expect(decision.allowed, state).toBe(true);
    }
  });
});

function decoded(overrides: Record<string, unknown> = {}) {
  return parseDecodedTx({
    tx_hash: "ab".repeat(32),
    type: "transfer",
    pubkey: SIGNER,
    fee: 500,
    vin: [{ vtxo_id: INPUT_VTXO, value_sats: 2000 }],
    vout: [
      { owner: SIGNER, amount: 1000 },
      { owner: SIGNER, amount: 500 },
    ],
    ...overrides,
  });
}

describe("principal recipient verification", () => {
  it("draw principal must pay the borrower x-only key", () => {
    expect(verifyDecodedTransition(decoded(), { action: "DRAW", amountSats: 1000 }).signer).toBe(SIGNER);
    const diverted = decoded({
      vout: [
        { owner: THIRD_PARTY, amount: 1000 },
        { owner: SIGNER, amount: 500 },
      ],
    });
    expect(() => verifyDecodedTransition(diverted, { action: "DRAW", amountSats: 1000 })).toThrow(
      /borrower x-only key/,
    );
  });

  it("repay-to-self cannot extinguish debt", () => {
    expect(() =>
      verifyDecodedTransition(decoded(), { action: "REPAY", amountSats: 1000, lenderKeyHex: LENDER }),
    ).toThrow(/repay-to-self/);
  });

  it("repay principal must pay the configured lender", () => {
    const toLender = decoded({
      vout: [
        { owner: LENDER, amount: 1000 },
        { owner: SIGNER, amount: 500 },
      ],
    });
    expect(
      verifyDecodedTransition(toLender, { action: "REPAY", amountSats: 1000, lenderKeyHex: LENDER }).signer,
    ).toBe(SIGNER);
    const toThirdParty = decoded({
      vout: [
        { owner: THIRD_PARTY, amount: 1000 },
        { owner: SIGNER, amount: 500 },
      ],
    });
    expect(() =>
      verifyDecodedTransition(toThirdParty, { action: "REPAY", amountSats: 1000, lenderKeyHex: LENDER }),
    ).toThrow(/lender x-only key/);
  });

  it("repay fails closed without a configured lender, or when lender equals signer", () => {
    const toLender = decoded({
      vout: [
        { owner: LENDER, amount: 1000 },
        { owner: SIGNER, amount: 500 },
      ],
    });
    expect(() => verifyDecodedTransition(toLender, { action: "REPAY", amountSats: 1000 })).toThrow(
      /not configured/,
    );
    expect(() =>
      verifyDecodedTransition(decoded(), { action: "REPAY", amountSats: 1000, lenderKeyHex: SIGNER }),
    ).toThrow(/repay-to-self/);
  });
});

describe("locked VTXO input binding", () => {
  const locked = [
    { id: LOCKED_VTXO, sats: 3000 },
    { id: "66".repeat(32), sats: 2000 },
  ];

  it("parses locked entries with ids and rejects id-less entries", () => {
    expect(parseLockedVtxos({ vtxos: [{ id: LOCKED_VTXO, amount: 3000 }] })).toMatchObject({
      complete: true,
      sats: 3000,
      vtxos: [{ id: LOCKED_VTXO, sats: 3000 }],
    });
    expect(parseLockedVtxos({ vtxos: [{ amount: 3000 }] }).complete).toBe(false);
    expect(parseLockedVtxos({ vtxos: [] })).toMatchObject({ complete: true, empty: true });
  });

  it("dust unlock spending an unrelated VTXO is refused", () => {
    const dust = decoded({ fee: 100, vin: [{ vtxo_id: INPUT_VTXO, value_sats: 1100 }], vout: [{ owner: SIGNER, amount: 1000 }] });
    expect(() =>
      verifyDecodedTransition(dust, { action: "UNLOCK", amountSats: 0, lockedVtxos: locked }),
    ).toThrow(/spend every locked VTXO/);
  });

  it("partial unlock stranding the remainder is refused", () => {
    const partial = decoded({
      fee: 100,
      vin: [{ vtxo_id: LOCKED_VTXO, value_sats: 3000 }],
      vout: [{ owner: SIGNER, amount: 2900 }],
    });
    expect(() =>
      verifyDecodedTransition(partial, { action: "UNLOCK", amountSats: 0, lockedVtxos: locked }),
    ).toThrow(/spend every locked VTXO/);
  });

  it("unlock spending exactly the locked set and returning total collateral passes", () => {
    const full = decoded({
      fee: 500,
      vin: [
        { vtxo_id: LOCKED_VTXO, value_sats: 3000 },
        { vtxo_id: "66".repeat(32), value_sats: 2000 },
      ],
      vout: [{ owner: SIGNER, amount: 4500 }],
    });
    expect(verifyDecodedTransition(full, { action: "UNLOCK", amountSats: 0, lockedVtxos: locked }).signer).toBe(
      SIGNER,
    );
    const wrongValue = decoded({
      fee: 500,
      vin: [
        { vtxo_id: LOCKED_VTXO, value_sats: 2500 },
        { vtxo_id: "66".repeat(32), value_sats: 2000 },
      ],
      vout: [{ owner: SIGNER, amount: 4000 }],
    });
    expect(() =>
      verifyDecodedTransition(wrongValue, { action: "UNLOCK", amountSats: 0, lockedVtxos: locked }),
    ).toThrow(/does not match the locked VTXO value/);
  });

  it("draw and repay may not spend locked collateral", () => {
    const spendsLocked = decoded({ vin: [{ vtxo_id: LOCKED_VTXO, value_sats: 2000 }] });
    expect(() =>
      verifyDecodedTransition(spendsLocked, { action: "DRAW", amountSats: 1000, lockedVtxos: locked }),
    ).toThrow(/locked collateral/);
  });
});

describe("live adapter money gates", () => {
  const envKeys = [
    "TACHI_NETWORK",
    "ALLOWED_VAULT_REFS",
    "TACHI_VAULT_REF",
    "KILL_SWITCH",
    "LIVE_MAX_FEE_SATS",
    "MAX_TEST_SATS",
    "CREDIT_UNIT_SATS",
    "LENDER_XONLY_PUBKEY",
  ] as const;

  beforeEach(() => {
    process.env.TACHI_NETWORK = "signet";
    process.env.ALLOWED_VAULT_REFS = VAULT;
    process.env.TACHI_VAULT_REF = VAULT;
    process.env.KILL_SWITCH = "false";
    process.env.LIVE_MAX_FEE_SATS = "5000";
    process.env.MAX_TEST_SATS = "5000";
    process.env.CREDIT_UNIT_SATS = "10";
    delete process.env.LENDER_XONLY_PUBKEY;
    resetNetworkAttestationCache();
  });

  afterEach(() => {
    for (const key of envKeys) delete process.env[key];
    resetNetworkAttestationCache();
  });

  function stubAdapter(options: {
    decodePayload?: unknown;
    lockedPayload?: unknown;
    broadcastThrows?: boolean;
    addressVtxos?: unknown;
  } = {}) {
    const calls: string[] = [];
    const client: LiveChainClient = {
      baseUrl: "https://stub-daemon.test",
      getNodeInfo: async () => ({ chain_id: "tachi-signet-1", network: "signet" }),
      getLockedVtxos: async () => {
        calls.push("locked");
        return options.lockedPayload ?? { vault: VAULT, count: 1, vtxos: [{ id: LOCKED_VTXO, amount: 5000 }] };
      },
      decodeTransaction: async () => {
        calls.push("decode");
        return (
          options.decodePayload ?? {
            tx_hash: "cd".repeat(32),
            type: "transfer",
            pubkey: SIGNER,
            fee: 500,
            vin: [{ vtxo_id: INPUT_VTXO, value_sats: 2000 }],
            vout: [
              { owner: SIGNER, amount: 1000 },
              { owner: SIGNER, amount: 500 },
            ],
          }
        );
      },
      listVaults: async () => ({ vaults: [{ address: VAULT, user_key: SIGNER }] }),
      getAddressVtxos: async () =>
        options.addressVtxos ?? { vtxos: [{ id: INPUT_VTXO, spent: false, locked: false }] },
      broadcastTxSync: async () => {
        calls.push("broadcast");
        if (options.broadcastThrows) throw new Error("socket hang up");
        return { result: { code: 0, hash: "cd".repeat(32), log: "" } };
      },
      getTransaction: async () => ({ state: "committed", blockhash: "blk", epoch: 7 }),
    };
    return { adapter: new LiveTachiAdapter({ client, sleep: async () => {} }), calls };
  }

  it("broadcast throw is UNCONFIRMED with the daemon hash, never REJECTED", async () => {
    const { adapter } = stubAdapter({ broadcastThrows: true });
    let caught: unknown;
    try {
      await adapter.submitCreditTransition({
        positionId: "pos_1",
        action: "DRAW",
        amount: 100,
        txHex: REAL_TX_HEX,
        vaultRef: VAULT,
      });
    } catch (error) {
      caught = error;
    }
    expect(isTachiLiveError(caught, "UNCONFIRMED")).toBe(true);
    expect(isTachiLiveError(caught, "REJECTED")).toBe(false);
    expect((caught as { txHash?: string }).txHash).toBe("cd".repeat(32));
  });

  it("live repay-to-self is refused before broadcast; repay to lender passes", async () => {
    process.env.LENDER_XONLY_PUBKEY = LENDER;
    const selfPay = stubAdapter();
    await expect(
      selfPay.adapter.submitCreditTransition({
        positionId: "pos_1",
        action: "REPAY",
        amount: 100,
        txHex: REAL_TX_HEX,
        vaultRef: VAULT,
      }),
    ).rejects.toThrow(/repay-to-self/);
    expect(selfPay.calls).not.toContain("broadcast");

    const toLender = stubAdapter({
      decodePayload: {
        tx_hash: "cd".repeat(32),
        type: "transfer",
        pubkey: SIGNER,
        fee: 500,
        vin: [{ vtxo_id: INPUT_VTXO, value_sats: 2000 }],
        vout: [
          { owner: LENDER, amount: 1000 },
          { owner: SIGNER, amount: 500 },
        ],
      },
    });
    const result = await toLender.adapter.submitCreditTransition({
      positionId: "pos_1",
      action: "REPAY",
      amount: 100,
      txHex: REAL_TX_HEX,
      vaultRef: VAULT,
    });
    expect(result.confirmed).toBe(true);
  });

  it("live repay fails closed when no lender is configured", async () => {
    const { adapter, calls } = stubAdapter({
      decodePayload: {
        tx_hash: "cd".repeat(32),
        type: "transfer",
        pubkey: SIGNER,
        fee: 500,
        vin: [{ vtxo_id: INPUT_VTXO, value_sats: 2000 }],
        vout: [
          { owner: LENDER, amount: 1000 },
          { owner: SIGNER, amount: 500 },
        ],
      },
    });
    await expect(
      adapter.submitCreditTransition({
        positionId: "pos_1",
        action: "REPAY",
        amount: 100,
        txHex: REAL_TX_HEX,
        vaultRef: VAULT,
      }),
    ).rejects.toThrow(/not configured/);
    expect(calls).not.toContain("broadcast");
  });

  it("live dust unlock is refused before broadcast", async () => {
    const { adapter, calls } = stubAdapter({
      decodePayload: {
        tx_hash: "cd".repeat(32),
        type: "transfer",
        pubkey: SIGNER,
        fee: 100,
        vin: [{ vtxo_id: INPUT_VTXO, value_sats: 1100 }],
        vout: [{ owner: SIGNER, amount: 1000 }],
      },
    });
    await expect(
      adapter.submitCreditTransition({
        positionId: "pos_1",
        action: "UNLOCK",
        amount: 0,
        txHex: REAL_TX_HEX,
        vaultRef: VAULT,
      }),
    ).rejects.toThrow(/locked VTXO/);
    expect(calls).not.toContain("broadcast");
  });

  it("live draw spending a daemon-flagged locked input is refused", async () => {
    const { adapter, calls } = stubAdapter({
      addressVtxos: { vtxos: [{ id: INPUT_VTXO, spent: false, locked: true }] },
    });
    await expect(
      adapter.submitCreditTransition({
        positionId: "pos_1",
        action: "DRAW",
        amount: 100,
        txHex: REAL_TX_HEX,
        vaultRef: VAULT,
      }),
    ).rejects.toThrow(/locked for the vault/);
    expect(calls).not.toContain("broadcast");
  });
});

// --- Route-level pending reconciliation against a stubbed live daemon ---

const daemon = vi.hoisted(() => ({
  commitStates: [] as Array<{ state: string; blockhash?: string; epoch?: number; code?: number }>,
  broadcasts: 0,
}));

vi.mock("@/lib/tachi/read-only", () => ({
  readTachiSnapshot: vi.fn(async () => ({
    observedAt: new Date().toISOString(),
    network: "signet",
    baseUrl: "https://stub-daemon.test",
    vault: {
      address: "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3",
      lockedVtxoCount: 1,
      lockedSats: 5000,
      readComplete: true,
      reason: "1 locked VTXO(s)",
    },
    binding: {
      expectedChainId: "tachi-signet-1",
      advertisedChainId: "tachi-signet-1",
      matched: true,
      detail: "matched",
    },
  })),
}));

vi.mock("@/lib/tachi/live-client", () => ({
  createLiveChainClient: () => ({
    baseUrl: "https://stub-daemon.test",
    getNodeInfo: async () => ({ chain_id: "tachi-signet-1", network: "signet" }),
    getLockedVtxos: async () => ({
      vault: "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3",
      count: 1,
      vtxos: [{ id: "55".repeat(32), amount: 5000 }],
    }),
    decodeTransaction: async () => ({
      tx_hash: "cafe1234deadbeef0123456789abcdef0123456789abcdef0123456789abcdef",
      type: "transfer",
      pubkey: "11".repeat(32),
      fee: 500,
      vin: [{ vtxo_id: "22".repeat(32), value_sats: 2000 }],
      vout: [
        { owner: "11".repeat(32), amount: 1000 },
        { owner: "11".repeat(32), amount: 500 },
      ],
    }),
    listVaults: async () => ({
      vaults: [{ address: "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3", user_key: "11".repeat(32) }],
    }),
    getAddressVtxos: async () => ({ vtxos: [{ id: "22".repeat(32), spent: false, locked: false }] }),
    broadcastTxSync: async () => {
      daemon.broadcasts += 1;
      return {
        result: {
          code: 0,
          hash: "cafe1234deadbeef0123456789abcdef0123456789abcdef0123456789abcdef",
          log: "",
        },
      };
    },
    getTransaction: async () => {
      const state = daemon.commitStates.shift() ?? { state: "committed", blockhash: "block-9", epoch: 9 };
      return { ...state, blockhash: state.blockhash ?? "", epoch: state.epoch ?? 0, log: "" };
    },
  }),
}));

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-audit-money-"));

import { POST as connectPost } from "@/app/api/wallet/connect/route";
import { POST as drawPost } from "@/app/api/draw/route";
import { clearSessions, SESSION_HEADER } from "@/lib/auth/sessions";
import { clearRateLimits } from "@/lib/security/rate-limit";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { signTransitionRequest } from "@/lib/wallet/transition-builder";
import { resetStore } from "@/lib/store";
import { resetTachiAdapterCache } from "@/lib/tachi";

function jsonRequest(url: string, body: unknown, token?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers[SESSION_HEADER] = token;
  return new Request(`http://localhost${url}`, { method: "POST", headers, body: JSON.stringify(body) });
}

describe("pending draw reconciliation at the route", () => {
  const envKeys = [
    "LIVE_TACHI_ENABLED",
    "PROOF_MODE",
    "KILL_SWITCH",
    "TACHI_VAULT_REF",
    "ALLOWED_VAULT_REFS",
    "TACHI_NETWORK",
    "MAX_TEST_SATS",
    "CREDIT_UNIT_SATS",
    "LIVE_CONFIRM_TIMEOUT_MS",
    "LIVE_POLL_INTERVAL_MS",
    "DEFAULT_INTEREST_RATE_BPS",
    "DEFAULT_TERM_DAYS",
    "DEFAULT_SCHEDULE_KIND",
  ] as const;

  beforeEach(async () => {
    process.env.LIVE_TACHI_ENABLED = "true";
    process.env.PROOF_MODE = "live";
    process.env.KILL_SWITCH = "false";
    process.env.TACHI_NETWORK = "signet";
    process.env.TACHI_VAULT_REF = VAULT;
    process.env.ALLOWED_VAULT_REFS = VAULT;
    process.env.MAX_TEST_SATS = "5000";
    process.env.CREDIT_UNIT_SATS = "10";
    process.env.LIVE_CONFIRM_TIMEOUT_MS = "1000";
    process.env.LIVE_POLL_INTERVAL_MS = "5000";
    daemon.commitStates = [];
    daemon.broadcasts = 0;
    await resetStore();
    clearSessions();
    clearRateLimits();
    resetTachiAdapterCache();
    resetNetworkAttestationCache();
  });

  afterEach(async () => {
    for (const key of envKeys) delete process.env[key];
    clearSessions();
    await resetStore();
    resetTachiAdapterCache();
    resetNetworkAttestationCache();
  });

  async function connectAndPendingDraw() {
    const kp = generateSessionKeypair();
    const possession = issuePossessionChallenge(VAULT, kp.publicKey);
    const connect = await connectPost(
      jsonRequest("/api/wallet/connect", {
        vaultRef: VAULT,
        sessionPublicKey: kp.publicKey,
        possessionNonce: possession.nonce,
        possessionSignature: signCanonical(possession.challenge, kp.privateKey),
      }),
    );
    const data = await connect.json();
    const token = data.sessionToken as string;
    const positionId = data.position.id as string;
    const body = {
      amount: 100,
      nonce: 0,
      signature: signTransitionRequest(kp.privateKey, {
        positionId,
        vaultRef: VAULT,
        action: "DRAW",
        amount: 100,
        nonce: 0,
      }),
      txHex: REAL_TX_HEX,
    };
    daemon.commitStates = [{ state: "pending" }];
    const first = await (await drawPost(jsonRequest("/api/draw", body, token))).json();
    expect(first.decision).toBe("DENY");
    expect(first.reconcile).toBe(true);
    expect(first.position.debtUnits).toBe(0);
    expect(daemon.broadcasts).toBe(1);
    return { body, token, first };
  }

  it("retry while still pending returns the journaled DENY without re-broadcasting", async () => {
    const { body, token, first } = await connectAndPendingDraw();
    daemon.commitStates = [{ state: "pending" }];
    const retry = await (await drawPost(jsonRequest("/api/draw", body, token))).json();
    expect(retry.decision).toBe("DENY");
    expect(retry.receipt.receiptDigest).toBe(first.receipt.receiptDigest);
    expect(daemon.broadcasts).toBe(1);
  });

  it("retry after commit applies the draw to the ledger exactly once", async () => {
    const { body, token } = await connectAndPendingDraw();
    daemon.commitStates = [{ state: "committed", blockhash: "block-9", epoch: 9 }];
    const retry = await (await drawPost(jsonRequest("/api/draw", body, token))).json();
    expect(retry.decision).toBe("ALLOW");
    expect(retry.reconciled).toBe(true);
    expect(retry.position.debtUnits).toBe(100);
    expect(retry.position.nonce).toBe(1);
    expect(retry.position.state).toBe("ACTIVE");
    expect(daemon.broadcasts).toBe(1);

    // A further replay is a plain idempotent ALLOW, still no re-broadcast.
    const replay = await (await drawPost(jsonRequest("/api/draw", body, token))).json();
    expect(replay.decision).toBe("ALLOW");
    expect(replay.position.debtUnits).toBe(100);
    expect(daemon.broadcasts).toBe(1);
  });

  it("reconciled first draw keeps the server terms journaled at broadcast, not later env config", async () => {
    process.env.DEFAULT_INTEREST_RATE_BPS = "1234";
    process.env.DEFAULT_TERM_DAYS = "45";
    const { body, token } = await connectAndPendingDraw();
    // Operator config changes while the broadcast outcome is ambiguous.
    process.env.DEFAULT_INTEREST_RATE_BPS = "800";
    process.env.DEFAULT_TERM_DAYS = "90";
    daemon.commitStates = [{ state: "committed", blockhash: "block-9", epoch: 9 }];
    const retry = await (await drawPost(jsonRequest("/api/draw", body, token))).json();
    expect(retry.decision).toBe("ALLOW");
    expect(retry.reconciled).toBe(true);
    expect(retry.position.loanTerms).toMatchObject({
      preset: "server",
      interestRateBps: 1234,
      termDays: 45,
    });
  });

  it("retry after definitive failure clears the journal and executes fresh", async () => {
    const { body, token } = await connectAndPendingDraw();
    // First status read (reconciliation) reports failure; the fresh
    // attempt then broadcasts again and commits.
    daemon.commitStates = [{ state: "failed", code: 5 }];
    const retry = await (await drawPost(jsonRequest("/api/draw", body, token))).json();
    expect(retry.decision).toBe("ALLOW");
    expect(retry.position.debtUnits).toBe(100);
    expect(retry.position.state).toBe("ACTIVE");
    expect(daemon.broadcasts).toBe(2);
  });
});
