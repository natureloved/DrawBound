export type CreditState =
  | "EMPTY"
  | "COLLATERALIZED"
  | "CREDIT_OPEN"
  | "ACTIVE"
  | "FROZEN"
  | "REPAID"
  | "UNLOCKABLE"
  | "EXITED";

export type ExitStatus = "UNKNOWN" | "LOCKED" | "COUNTDOWN" | "AVAILABLE" | "EXITED";
export type ProofVerification = "VERIFIED" | "INVALID" | "UNVERIFIED";

/** Where a loan-health proof came from; surfaced in receipts and API responses. */
export type ProofSource = "fixture" | "derived" | "oracle";

export interface LoanHealthProof {
  positionId: string;
  network: string;
  collateralRef: string;
  covenantVersion: string;
  healthBps: number;
  observedAt: string;
  expiresAt: string;
  digest: string;
  verification: ProofVerification;
  /** Provenance of the attestation. Unsigned derived/fixture proofs are labeled as such. */
  source?: ProofSource;
  /** Optional BIP-340 Schnorr signature over the 32-byte digest (hex). */
  signature?: string;
  /** X-only public key (32-byte hex) of the oracle/relay that signed the digest. */
  oraclePubkey?: string;
}

export interface CreditPosition {
  id: string;
  vaultRef: string;
  collateralSats: number;
  debtUnits: number;
  creditLimitUnits: number;
  minHealthBps: number;
  state: CreditState;
  latestProof?: LoanHealthProof;
  exitStatus: ExitStatus;
  drawCount: number;
  nonce: number;
  /** BIP-322 ownership address bound to this vault (env, daemon vault record, or admin pin). */
  ownershipAddress?: string;
  /** True for per-visitor demo positions; never shared between visitors. */
  demo?: boolean;
}

export type Action = "DRAW" | "REPAY" | "UNLOCK";

export interface DecisionReceipt {
  id: string;
  positionId: string;
  action: Action;
  requestedAmount: number;
  proofDigest?: string;
  previousState: CreditState;
  result: "ALLOW" | "DENY";
  reason: string;
  resultingState: CreditState;
  transitionRef?: string;
  createdAt: string;
  receiptDigest: string;
}

export interface HealthAttestationV1 {
  schema: "drawbound.health.v1";
  network: string;
  positionId: string;
  vaultRef: string;
  covenantVersion: string;
  healthBps: number;
  observedAt: string;
  expiresAt: string;
  proofDigest: string;
  verifier: string;
  verifierSignature: string;
  nonce: string;
}

export interface SeenTxRecord {
  /** SHA-256 of the normalized txHex bytes. */
  fingerprint: string;
  txHash?: string;
  positionId: string;
  action: Action;
  amount: number;
  /** Position nonce the claim was made under, when known. */
  nonce?: number;
  createdAt: string;
}

export type TransitionJournalStatus =
  /** Persisted before broadcast; outcome unknown if the process dies here. */
  | "PREPARED"
  /** Daemon accepted the broadcast; local commit has not landed yet. */
  | "BROADCAST"
  /** Broadcast submitted but inclusion unconfirmed. */
  | "PENDING"
  /** Recovery found an unresolved journal and froze the position. */
  | "RECONCILE_REQUIRED";

/**
 * Write-ahead journal for one live transition.
 *
 * The entry is durably persisted BEFORE the transaction is broadcast. A crash
 * between broadcast and the local position commit therefore leaves evidence:
 * on the next load, recovery either proves the commit landed (nonce advanced
 * or an ALLOW receipt carries the hash) and clears the entry, or freezes the
 * position and records a reconciliation receipt so the transition can never
 * be blindly re-broadcast as a second, different transaction.
 */
export interface TransitionJournalEntry {
  /** SHA-256 of the idempotency fingerprint; the storage key. */
  id: string;
  /** Idempotency fingerprint of the signed request that owns this entry. */
  fingerprint: string;
  positionId: string;
  vaultRef: string;
  action: Action;
  amount: number;
  nonce: number;
  /** SHA-256 of the txHex bytes, when a real transaction was submitted. */
  txFingerprint?: string;
  txHash?: string;
  transitionRef?: string;
  status: TransitionJournalStatus;
  createdAt: string;
  updatedAt: string;
}
