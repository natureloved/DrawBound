import { createHash, createHmac, randomUUID } from "node:crypto";
import type { DecisionReceipt } from "../domain/types";
import { env } from "../config/env";

export function createReceiptId(): string {
  return `rcpt_${randomUUID()}`;
}

/** MAC over the digest: the digest binds the content, the MAC binds issuance. */
export function receiptMacFor(receiptDigest: string, secret: string): string {
  return createHmac("sha256", secret).update(`drawbound-receipt-v1:${receiptDigest}`).digest("hex");
}

export function createReceipt(
  input: Omit<DecisionReceipt, "receiptDigest" | "receiptMac" | "receiptMacAlg">,
): DecisionReceipt {
  const receiptDigest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const secret = env.sessionSecret();
  // No secret (local fixture only): digest-only receipt, honestly unsigned.
  // Production refuses to boot/sign sessions without SESSION_SECRET, so a
  // production receipt always carries the MAC.
  if (!secret) return { ...input, receiptDigest };
  return {
    ...input,
    receiptDigest,
    receiptMac: receiptMacFor(receiptDigest, secret),
    receiptMacAlg: "HMAC-SHA256" as const,
  };
}
