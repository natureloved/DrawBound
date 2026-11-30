import { describe, expect, it } from "vitest";
import { payments, networks } from "bitcoinjs-lib";
// Side-effect import: bitcoinjs-lib v7 needs an ECC lib, and the Taurus SDK
// initializes one on import (same reason SatsLoom's adapter works). Without
// this, payments.p2tr throws "No ECC Library provided".
import "@tachibtc/taurus-vault-core";
import {
  assertDrawOutputOwners,
  assertNoVaultAddressOutput,
  borrowerP2trAddress,
  buildDrawOutputs,
  p2trOutputKeyHex,
} from "@/lib/tachi/draw-outputs.mts";

/**
 * Ownership rules for draw transfers (x-only-key fix, 2026-11-30): draw and
 * change outputs must be owned by the borrower's x-only key, never by a
 * vault P2TR address — a VTXO paid to a vault address is owned by the
 * address's Taproot output key, which nobody holds, so both live draws'
 * outputs (1,000-sat draws, 7,990-sat change) are stranded.
 */

// x-only key of private key 1 (0x01) — a fixed public test vector, no real key.
const TEST_X_ONLY = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
// Pinned addresses for TEST_X_ONLY, derived with payments.p2tr({ pubkey }).
const TEST_X_ONLY_SIGNET = "tb1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq47zagq";
const TEST_X_ONLY_REGTEST = "bcrt1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqc8gma6";
const VAULT_ADDRESS = "tb1pdpfdr5uqdy6l3p3tut8czg22y7q4v64tw387kkxkfs34t6f6r66q6xv2cw";

describe("borrowerP2trAddress", () => {
  it("derives the pinned signet address for a known x-only key", () => {
    expect(borrowerP2trAddress(TEST_X_ONLY, "signet")).toBe(TEST_X_ONLY_SIGNET);
  });

  it("derives the pinned regtest address for a known x-only key", () => {
    expect(borrowerP2trAddress(TEST_X_ONLY, "regtest")).toBe(TEST_X_ONLY_REGTEST);
  });

  it("derives an address whose Taproot output key IS the x-only key, verbatim", () => {
    const address = borrowerP2trAddress(TEST_X_ONLY, "signet");
    const { output } = payments.p2tr({ pubkey: Buffer.from(TEST_X_ONLY, "hex"), network: networks.testnet });
    // scriptPubKey is OP_1 <32-byte program>; the program must be the key itself.
    expect(Buffer.from(output!.subarray(2)).toString("hex")).toBe(TEST_X_ONLY.toLowerCase());
    expect(address.startsWith("tb1p")).toBe(true);
  });

  it("throws on anything that is not a 64-hex-char x-only key", () => {
    expect(() => borrowerP2trAddress("abcd", "signet")).toThrow(/x-only public key/);
    expect(() => borrowerP2trAddress(`${TEST_X_ONLY}00`, "signet")).toThrow(/x-only public key/);
    expect(() => borrowerP2trAddress("zz".repeat(32), "signet")).toThrow(/x-only public key/);
    expect(() => borrowerP2trAddress("", "signet")).toThrow(/x-only public key/);
  });
});

describe("buildDrawOutputs", () => {
  it("pays the draw and the change to the borrower address", () => {
    const outputs = buildDrawOutputs({
      drawAddress: TEST_X_ONLY_SIGNET,
      changeAddress: TEST_X_ONLY_SIGNET,
      amountSats: 1000n,
      changeSats: 7990n,
    });
    expect(outputs).toEqual([
      { address: TEST_X_ONLY_SIGNET, valueSats: 1000n },
      { address: TEST_X_ONLY_SIGNET, valueSats: 7990n },
    ]);
  });

  it("allows an explicit recipient for the draw output while change stays with the borrower", () => {
    // x-only key of private key 2 — a second fixed public test vector.
    const recipient = borrowerP2trAddress("c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5", "signet");
    const outputs = buildDrawOutputs({
      drawAddress: recipient,
      changeAddress: TEST_X_ONLY_SIGNET,
      amountSats: 1000n,
      changeSats: 7990n,
    });
    expect(outputs).toEqual([
      { address: recipient, valueSats: 1000n },
      { address: TEST_X_ONLY_SIGNET, valueSats: 7990n },
    ]);
  });

  it("omits the change output when change is zero", () => {
    const outputs = buildDrawOutputs({
      drawAddress: TEST_X_ONLY_SIGNET,
      changeAddress: TEST_X_ONLY_SIGNET,
      amountSats: 9990n,
      changeSats: 0n,
    });
    expect(outputs).toEqual([{ address: TEST_X_ONLY_SIGNET, valueSats: 9990n }]);
  });

  it("refuses a non-positive draw amount and negative change", () => {
    expect(() =>
      buildDrawOutputs({ drawAddress: TEST_X_ONLY_SIGNET, changeAddress: TEST_X_ONLY_SIGNET, amountSats: 0n, changeSats: 1n }),
    ).toThrow(/positive/);
    expect(() =>
      buildDrawOutputs({ drawAddress: TEST_X_ONLY_SIGNET, changeAddress: TEST_X_ONLY_SIGNET, amountSats: 1000n, changeSats: -1n }),
    ).toThrow(/negative/);
  });
});

describe("p2trOutputKeyHex", () => {
  it("returns the x-only key itself for an address derived from that key", () => {
    expect(p2trOutputKeyHex(TEST_X_ONLY_SIGNET)).toBe(TEST_X_ONLY.toLowerCase());
    expect(p2trOutputKeyHex(TEST_X_ONLY_REGTEST)).toBe(TEST_X_ONLY.toLowerCase());
  });

  it("throws on a non-P2TR address and on garbage", () => {
    // P2WPKH (witness version 0).
    expect(() => p2trOutputKeyHex("tb1qtxgzt8ss0dgud8558v0tq08qdgk8xmfwczxrfe")).toThrow(/Not a P2TR address/);
    expect(() => p2trOutputKeyHex("not-an-address")).toThrow(/bech32/);
  });
});

describe("assertNoVaultAddressOutput", () => {
  it("passes when neither output is the vault address", () => {
    expect(() =>
      assertNoVaultAddressOutput(
        [{ address: TEST_X_ONLY_SIGNET }, { address: TEST_X_ONLY_SIGNET }],
        VAULT_ADDRESS,
      ),
    ).not.toThrow();
  });

  it("refuses a draw output paid to the vault address (the stranded shape)", () => {
    expect(() =>
      assertNoVaultAddressOutput([{ address: VAULT_ADDRESS }, { address: TEST_X_ONLY_SIGNET }], VAULT_ADDRESS),
    ).toThrow(/Refusing transfer output to vault P2TR address/);
  });

  it("refuses a change output paid to the vault address", () => {
    expect(() =>
      assertNoVaultAddressOutput([{ address: TEST_X_ONLY_SIGNET }, { address: VAULT_ADDRESS }], VAULT_ADDRESS),
    ).toThrow(/Refusing transfer output to vault P2TR address/);
  });

  it("matches the vault address case-insensitively", () => {
    expect(() => assertNoVaultAddressOutput([{ address: VAULT_ADDRESS.toUpperCase() }], VAULT_ADDRESS)).toThrow(
      /Refusing transfer output to vault P2TR address/,
    );
  });
});

describe("assertDrawOutputOwners", () => {
  it("passes when both decoded outputs are owned by the borrower key", () => {
    expect(() =>
      assertDrawOutputOwners(
        [
          { owner: TEST_X_ONLY, amountSats: 1000n },
          { owner: TEST_X_ONLY, amountSats: 7990n },
        ],
        [TEST_X_ONLY, TEST_X_ONLY],
      ),
    ).not.toThrow();
  });

  it("passes when the two outputs have different expected owners (explicit recipient)", () => {
    const recipientKey = "f".repeat(64);
    expect(() =>
      assertDrawOutputOwners(
        [
          { owner: recipientKey, amountSats: 1000n },
          { owner: TEST_X_ONLY, amountSats: 7990n },
        ],
        [recipientKey, TEST_X_ONLY],
      ),
    ).not.toThrow();
  });

  it("refuses a decoded output owned by a key nobody holds (vault output key)", () => {
    const vaultOutputKey = "a".repeat(64);
    expect(() =>
      assertDrawOutputOwners(
        [
          { owner: vaultOutputKey, amountSats: 1000n },
          { owner: TEST_X_ONLY, amountSats: 7990n },
        ],
        [TEST_X_ONLY, TEST_X_ONLY],
      ),
    ).toThrow(/not one of the expected borrower keys/);
  });

  it("refuses a count mismatch", () => {
    expect(() =>
      assertDrawOutputOwners([{ owner: TEST_X_ONLY, amountSats: 1000n }], [TEST_X_ONLY, TEST_X_ONLY]),
    ).toThrow(/expected 2/);
  });
});
