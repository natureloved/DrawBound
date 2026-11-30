import { address as btcAddress, networks, payments } from "bitcoinjs-lib";

/**
 * Draw outputs must be owned by the borrower's key — never by a vault P2TR
 * address.
 *
 * The Tachi team's 2026-11-30 correction: a transfer output paid to a vault
 * P2TR address mints a VTXO owned by that address's Taproot output key — a
 * key nobody holds — so the funds are stranded and unrecoverable (both live
 * draws did exactly this: the 1,000-sat draw outputs and the 7,990-sat
 * change outputs are all stranded). A transfer output paid to the address
 * derived from the borrower's x-only key mints a VTXO owned by that key, so
 * the borrower can spend it with their own signature — no quorum, no CSV
 * exit. The address form is `payments.p2tr({ pubkey: xOnly })`: in
 * bitcoinjs-lib the `pubkey` option is the output key, used verbatim, while
 * `internalPubkey` would be tweaked (BIP-341) and produce an output key
 * nobody's raw key matches.
 *
 * This module is pure and unit-tested (`src/tests/draw-outputs.test.ts`).
 * `scripts/build-transition.mts` is the only builder that uses it.
 */

/** Networks a draw transfer can be built for. Signet and testnet share the `tb` bech32 prefix. */
export type DrawNetwork = "signet" | "regtest";

/** A transfer output as the builders pass it: a destination address and a value. */
export interface DrawOutput {
  address: string;
  valueSats: bigint;
}

/**
 * P2TR address whose Taproot output key IS the given x-only key, verbatim.
 * Throws on anything that is not a 64-hex-char x-only public key, or when no
 * address can be derived.
 */
export function borrowerP2trAddress(xOnlyHex: string, network: DrawNetwork): string {
  if (!/^[0-9a-f]{64}$/i.test(xOnlyHex)) {
    throw new Error(`Not an x-only public key (64 hex chars): ${xOnlyHex.slice(0, 16)}…`);
  }
  const bitcoinNetwork = network === "regtest" ? networks.regtest : networks.testnet;
  try {
    const { address } = payments.p2tr({ pubkey: Buffer.from(xOnlyHex, "hex"), network: bitcoinNetwork });
    if (!address) throw new Error("no address derived");
    return address;
  } catch (error) {
    throw new Error(
      `Could not derive a P2TR address for x-only key ${xOnlyHex.slice(0, 16)}…: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The two outputs of a draw transfer: the draw amount to the draw address and
 * the change to the change address. A draw pays both to the borrower's key
 * address; an explicit recipient may replace the draw address only. A zero
 * change is omitted — a zero-value output is not a real output.
 */
export function buildDrawOutputs(input: {
  drawAddress: string;
  changeAddress: string;
  amountSats: bigint;
  changeSats: bigint;
}): DrawOutput[] {
  if (input.amountSats <= 0n) throw new Error("Draw amount must be a positive number of satoshis");
  if (input.changeSats < 0n) throw new Error("Draw change cannot be negative");
  const outputs: DrawOutput[] = [{ address: input.drawAddress, valueSats: input.amountSats }];
  if (input.changeSats > 0n) outputs.push({ address: input.changeAddress, valueSats: input.changeSats });
  return outputs;
}

/**
 * The 32-byte Taproot output key (witness program) of a P2TR address, as
 * hex. For an address derived from an x-only key this is the key itself.
 * Throws on anything that is not a P2TR (witness version 1, 32-byte
 * program) address.
 */
export function p2trOutputKeyHex(address: string): string {
  let decoded: ReturnType<typeof btcAddress.fromBech32>;
  try {
    decoded = btcAddress.fromBech32(address);
  } catch {
    throw new Error(`Not a valid bech32 address: ${address}`);
  }
  if (decoded.version !== 1 || decoded.data.length !== 32) {
    throw new Error(`Not a P2TR address: ${address}`);
  }
  return Buffer.from(decoded.data).toString("hex");
}

/**
 * Refuse any transfer output paid to a vault P2TR address. A VTXO minted to
 * that address is owned by the address's Taproot output key, which nobody
 * holds — the funds would be stranded exactly like both live draws' outputs
 * were. Fail closed with the reason, so a builder that regresses stops
 * before anything is signed.
 */
export function assertNoVaultAddressOutput(
  outputs: ReadonlyArray<{ address: string }>,
  vaultAddress: string,
): void {
  const vault = vaultAddress.toLowerCase();
  for (const output of outputs) {
    if (output.address.toLowerCase() === vault) {
      throw new Error(
        `Refusing transfer output to vault P2TR address ${vaultAddress}: a VTXO paid to a vault address is owned by ` +
          `the address's Taproot output key, which nobody holds, so the funds would be stranded and unrecoverable. ` +
          `Pay the borrower's x-only key instead.`,
      );
    }
  }
}

/**
 * Check the daemon's decode of a built transfer: every output must be owned
 * by one of the expected x-only keys (the borrower's key, or an explicit
 * recipient's key). Pass one expected owner per output, in any order —
 * duplicates allowed when two outputs share an owner, as a draw's do. The
 * daemon echoes each output's owner as hex (`DecodedTachiTxOutput.owner`); a
 * vault output key here means the builder paid a vault address despite the
 * guards above, so the build stops before broadcast. Counts must match
 * exactly — a missing or extra output is a different transaction from the
 * one that was built.
 */
export function assertDrawOutputOwners(
  decodedOutputs: ReadonlyArray<{ owner: string; amountSats: bigint }>,
  expectedOwners: ReadonlyArray<string>,
): void {
  const expected = new Set(expectedOwners.map((owner) => owner.toLowerCase()));
  if (decodedOutputs.length !== expectedOwners.length) {
    throw new Error(
      `Daemon decoded ${decodedOutputs.length} output(s), expected ${expectedOwners.length}; the envelope did not survive encoding intact`,
    );
  }
  for (const output of decodedOutputs) {
    if (!expected.has(output.owner.toLowerCase())) {
      throw new Error(
        `Daemon decoded an output owned by ${output.owner.slice(0, 16)}…, which is not one of the expected borrower keys; ` +
          `refusing to broadcast a transfer whose outputs are not owned by the borrower`,
      );
    }
  }
}
