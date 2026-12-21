export type CreditState =
  | "EMPTY"
  | "COLLATERALIZED"
  | "CREDIT_OPEN"
  | "ACTIVE"
  | "FROZEN"
  | "DEFAULTED"
  | "LIQUIDATING"
  | "REPAID"
  | "UNLOCKABLE"
  | "EXITED";

export type ScheduleKind = "BULLET" | "INSTALLMENT";
export type DefaultTrigger = "MATURITY" | "HEALTH";
export type RecourseStatus = "OPEN" | "SETTLED";
export type TimelockStatus = "LOCKED" | "COUNTDOWN" | "AVAILABLE" | "EXITED";

export interface LoanTerms {
  preset: string;
  interestRateBps: number;
  termDays: number;
  scheduleKind: ScheduleKind;
  openedAt: string;
  maturityAt: string;
  dayCount: "ACT/365";
  compounding: "simple";
}

export interface RepaymentScheduleItem {
  index: number;
  kind: "INTEREST_CHECKPOINT" | "MATURITY" | "INSTALLMENT";
  dueAt: string;
  principalDueUnits: number;
  interestDueUnits: number;
  totalDueUnits: number;
  status: "SCHEDULED" | "DUE" | "PAID";
}

export interface TimelockView {
  csvBlocks: number;
  startedAt?: string;
  availableAt?: string;
  blocksRemaining?: number;
  status: TimelockStatus;
  path: string;
}

export interface LenderRecourse {
  trigger: DefaultTrigger;
  triggeredAt: string;
  claimUnits: number;
  penaltyUnits: number;
  settledUnits: number;
  status: RecourseStatus;
  penaltyWaived?: boolean;
  timelock: {
    csvBlocks: number;
    startedAt: string;
    availableAt: string;
  };
}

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

/** How the collateral number sizing a position was obtained. "modeled" is a
 * rehearsal substitute and must never be reported as a chain read. */
export type CollateralBasis = "modeled" | "live-chain-read" | "oracle-attestation";

export interface CreditPosition {
  id: string;
  vaultRef: string;
  collateralSats: number;
  /**
   * Total outstanding obligation in dbSTRC credit units: principal + accrued
   * interest. Health, remaining capacity, and payoff all use this figure.
   */
  debtUnits: number;
  /** Drawn principal still outstanding, in dbSTRC units. */
  principalUnits?: number;
  /** Unpaid simple interest accrued since lastAccrualAt, in dbSTRC units. */
  accruedInterestUnits?: number;
  /** principalUnits + accruedInterestUnits; kept equal to debtUnits. */
  totalDebtUnits?: number;
  /** Cumulative dbSTRC units issued by draws on this position. */
  issuedCreditUnits?: number;
  /** Ledger ticker; DrawBound issues dbSTRC units, not an on-chain token. */
  creditUnit?: "dbSTRC";
  loanTerms?: LoanTerms;
  lastAccrualAt?: string;
  recourse?: LenderRecourse;
  creditLimitUnits: number;
  minHealthBps: number;
  state: CreditState;
  latestProof?: LoanHealthProof;
  exitStatus: ExitStatus;
  drawCount: number;
  nonce: number;
  /** BIP-322 ownership address bound to this vault (env, daemon vault record, or admin pin). */
  ownershipAddress?: string;
  /**
   * SHA-256 of the session public key pinned on first connect (re-pinned to
   * the drawing session on an ALLOW draw, rotated only by a bound ownership
   * proof). Presenting that key with a fresh possession proof restores an
   * indebted position after a reload without an admin token. Only the hash
   * is stored, so a position read never hands out the restore key itself;
   * possession of the private key is still proven at connect.
   */
  restoreKeyHash?: string;
  /** Provenance of collateralSats; "modeled" must be labeled as such. */
  collateralBasis?: CollateralBasis;
  /** True for per-visitor demo positions; never shared between visitors. */
  demo?: boolean;
}

export type SignedAction = "DRAW" | "REPAY" | "UNLOCK";
export type Action = SignedAction | "DEFAULT";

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
  /**
   * HMAC-SHA256 over the receipt digest, keyed by SESSION_SECRET, present
   * whenever that secret is configured (always in production). The bare
   * digest only proves internal consistency; the MAC proves this server
   * issued the receipt. Absent in secret-less local fixture runs, where
   * receipts must not be described as signed.
   */
  receiptMac?: string;
  receiptMacAlg?: "HMAC-SHA256";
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
