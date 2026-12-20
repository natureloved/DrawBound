import { createHash, timingSafeEqual } from "node:crypto";
import type { DecisionReceipt } from "../domain/types";
import { env } from "../config/env";
import { receiptMacFor } from "./create";

/**
 * Verify a receipt's digest, and its issuance MAC when one is present.
 * A MAC-bearing receipt verified without the server secret fails closed:
 * internal consistency alone does not prove this server issued it.
 */
export function verifyReceipt(receipt: DecisionReceipt): boolean {
  const { receiptDigest, receiptMac, receiptMacAlg, ...input } = receipt;
  if (receiptDigest !== createHash("sha256").update(JSON.stringify(input)).digest("hex")) return false;
  // With a secret configured, a missing MAC is a stripped/forged receipt,
  // not a legacy one: fail closed. (Pre-MAC receipts verify only in the
  // secret-less fixture mode that issued them.)
  if (!receiptMac) return receiptMacAlg === undefined && !env.sessionSecret();
  if (receiptMacAlg !== "HMAC-SHA256") return false;
  const secret = env.sessionSecret();
  if (!secret) return false;
  const expected = Buffer.from(receiptMacFor(receiptDigest, secret), "hex");
  const presented = Buffer.from(receiptMac, "hex");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
