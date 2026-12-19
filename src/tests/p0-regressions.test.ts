import { describe, expect, it } from "vitest";
import { evaluateDraw } from "@/lib/domain/covenant";
import { ownershipBoundToVault } from "@/lib/auth/ownership";
import { parseDecodedTx, verifyDecodedTransition } from "@/lib/tachi/signet";
import { demoPositionId } from "@/app/api/wallet/connect/route";
import type { CreditPosition } from "@/lib/domain/types";

const base: CreditPosition = {
  id: "pos_x",
  vaultRef: "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3",
  collateralSats: 5000,
  debtUnits: 0,
  creditLimitUnits: 500,
  minHealthBps: 12500,
  state: "EXITED",
  exitStatus: "EXITED",
  drawCount: 3,
  nonce: 4,
};

describe("P0-1 EXITED is absorbing", () => {
  it("denied draw on exited position stays EXITED, never FROZEN", () => {
    const decision = evaluateDraw({ position: base, requestedAmount: 999 });
    expect(decision.allowed).toBe(false);
    expect(decision.resultingState).toBe("EXITED");
    const again = evaluateDraw({ position: { ...base, state: decision.resultingState }, requestedAmount: 1 });
    expect(again.allowed).toBe(false);
    expect(again.resultingState).toBe("EXITED");
  });
});

describe("P0-2 ownership must be bound to the vault", () => {
  it("unrelated key with no binding is not bound", async () => {
    await expect(
      ownershipBoundToVault({ vaultRef: base.vaultRef, ownershipAddress: "tb1punrelated" }),
    ).resolves.toBe(false);
  });
  it("env binding and pin bind only the named address", async () => {
    const envBindings = { [base.vaultRef]: "tb1powner" };
    await expect(
      ownershipBoundToVault({ vaultRef: base.vaultRef, ownershipAddress: "tb1powner", envBindings }),
    ).resolves.toBe(true);
    await expect(
      ownershipBoundToVault({ vaultRef: base.vaultRef, ownershipAddress: "tb1pother", envBindings }),
    ).resolves.toBe(false);
    await expect(
      ownershipBoundToVault({ vaultRef: base.vaultRef, ownershipAddress: "tb1powner", pinnedAddress: "tb1powner" }),
    ).resolves.toBe(true);
  });
  it("daemon vault record binds, daemon failure fails closed", async () => {
    // The daemon indexes vaults by user key hex, so the lookup requires the
    // presented ownership public key and receives its compressed form.
    const ownershipPublicKey = { compressedHex: `02${"ab".repeat(32)}`, xOnlyHex: "ab".repeat(32) };
    await expect(
      ownershipBoundToVault({
        vaultRef: base.vaultRef,
        ownershipAddress: "tb1powner",
        ownershipPublicKey,
        daemonLookup: async (userPublicKeyHex) => {
          expect(userPublicKeyHex).toBe(ownershipPublicKey.compressedHex);
          return [base.vaultRef];
        },
      }),
    ).resolves.toBe(true);
    await expect(
      ownershipBoundToVault({
        vaultRef: base.vaultRef,
        ownershipAddress: "tb1powner",
        ownershipPublicKey,
        daemonLookup: async () => {
          throw new Error("down");
        },
      }),
    ).resolves.toBe(false);
  });
});

describe("P0-3 decoded transition verification", () => {
  const signer = "11".repeat(32);
  const payload = {
    tx_hash: "ab".repeat(32),
    type: "transfer",
    pubkey: signer,
    fee: 500,
    vin: [{ vtxo_id: "22".repeat(32), value_sats: 2000 }],
    vout: [
      { owner: signer, amount: 1000 },
      { owner: signer, amount: 500 },
    ],
  };
  it("accepts a conserved draw paying principal plus signer change", () => {
    expect(verifyDecodedTransition(parseDecodedTx(payload), { action: "DRAW", amountSats: 1000 })).toEqual({
      signer,
    });
  });
  it("rejects wrong amount, vault output, wrong type, and non-conservation", () => {
    expect(() =>
      verifyDecodedTransition(parseDecodedTx(payload), { action: "DRAW", amountSats: 900 }),
    ).toThrow(/principal output/);
    expect(() =>
      verifyDecodedTransition(parseDecodedTx(payload), {
        action: "DRAW",
        amountSats: 1000,
        vaultOutputKeyHex: signer,
      }),
    ).toThrow(/stranded/);
    expect(() =>
      verifyDecodedTransition(parseDecodedTx({ ...payload, type: "vault_open" }), {
        action: "DRAW",
        amountSats: 1000,
      }),
    ).toThrow(/not a transfer/);
    expect(() =>
      verifyDecodedTransition(parseDecodedTx({ ...payload, fee: 1 }), { action: "DRAW", amountSats: 1000 }),
    ).toThrow(/not conserved/);
  });
});

describe("P0-4 demo positions are per visitor", () => {
  it("different session keys get different demo position ids", () => {
    const a = demoPositionId(base.vaultRef, "aa".repeat(32));
    const b = demoPositionId(base.vaultRef, "bb".repeat(32));
    expect(a).not.toBe(b);
    expect(demoPositionId(base.vaultRef, "aa".repeat(32))).toBe(a);
  });
});
