import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type {
  Action,
  CollateralBasis,
  CreditPosition,
  DecisionReceipt,
  LoanHealthProof,
  SeenTxRecord,
  TransitionJournalEntry,
} from "./domain/types";
import { calculateCreditLimit } from "./domain/covenant";
import { normalizeCreditPosition } from "./domain/credit";
import { fixtureProof } from "./proofs/fixtures";
import { db, seedDemoPosition, MAX_POSITIONS, PositionCapacityError, type PageOptions } from "./db/storage";

export { PositionCapacityError };
import { env } from "./config/env";
import { canonicalVaultRef } from "./wallet/address";
import { isDemoVault } from "./demo";
import { createReceipt, createReceiptId } from "./receipts/create";

/**
 * Multi-position credit store.
 *
 * Positions are keyed by a deterministic id derived from the canonical vault
 * ref, so reconnecting the same vault RESTORES its position (debt, state,
 * receipts) instead of clobbering it. Demo vaults are keyed per visitor.
 *
 * Every mutation runs under a per-position lock (reentrant for nested calls
 * in the same async context) and a shared store lock that reset takes
 * exclusively, so an unlocked read-modify-write can no longer overwrite a
 * committed transition, and reset cannot interleave with an in-flight one.
 * Persistence errors propagate: a mutation is only acked after the backend
 * confirms the write, and the in-memory map is updated after, not before.
 */

export function positionIdForVault(vaultRef: string): string {
  return `pos_${createHash("sha256").update(canonicalVaultRef(vaultRef), "utf8").digest("hex").slice(0, 32)}`;
}

const positions = new Map<string, CreditPosition>();
let loadPromise: Promise<void> | null = null;

// --- Locking ---

interface LockContext {
  held: Set<string>;
  sharedHeld: boolean;
}

const lockContext = new AsyncLocalStorage<LockContext>();
const positionLocks = new Map<string, Promise<unknown>>();

/**
 * Shared/exclusive store lock. Mutations hold it shared; reset holds it
 * exclusive. A waiting writer blocks new readers so reset cannot starve.
 */
class SharedExclusiveLock {
  private readers = 0;
  private writerActive = false;
  private waiters: Array<{ kind: "read" | "write"; resolve: () => void }> = [];

  private pump(): void {
    if (this.writerActive) return;
    if (this.waiters.length === 0) return;
    if (this.waiters[0].kind === "write") {
      if (this.readers > 0) return;
      const [writer] = this.waiters.splice(0, 1);
      this.writerActive = true;
      writer.resolve();
      return;
    }
    // Grant queued readers only up to the first waiting writer, so a writer
    // is never overtaken by readers that arrived after it.
    const firstWriter = this.waiters.findIndex((w) => w.kind === "write");
    const grantCount = firstWriter === -1 ? this.waiters.length : firstWriter;
    const granted = this.waiters.splice(0, grantCount);
    for (const reader of granted) {
      this.readers += 1;
      reader.resolve();
    }
  }

  async acquireShared(): Promise<() => void> {
    if (!this.writerActive && !this.waiters.some((w) => w.kind === "write")) {
      this.readers += 1;
    } else {
      await new Promise<void>((resolve) => this.waiters.push({ kind: "read", resolve }));
    }
    return () => {
      this.readers -= 1;
      this.pump();
    };
  }

  async acquireExclusive(): Promise<() => void> {
    if (!this.writerActive && this.readers === 0 && this.waiters.length === 0) {
      this.writerActive = true;
    } else {
      await new Promise<void>((resolve) => this.waiters.push({ kind: "write", resolve }));
    }
    return () => {
      this.writerActive = false;
      this.pump();
    };
  }
}

const storeLock = new SharedExclusiveLock();

async function withSharedStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const context = lockContext.getStore();
  if (context?.sharedHeld) return fn();
  const release = await storeLock.acquireShared();
  try {
    return await lockContext.run({ held: context?.held ?? new Set(), sharedHeld: true }, fn);
  } finally {
    release();
  }
}

/**
 * Per-position transition lock, reentrant within one async context.
 *
 * The credit gate is a read-modify-write (read position, evaluate covenant,
 * save position). Without serialization, two concurrent approved transitions
 * can both pass the nonce/credit-limit checks and the later save overwrites
 * the earlier one. Reentrancy matters because locked routes call locked
 * store helpers (setProof, savePosition, connectVault) as part of the same
 * atomic step; a non-reentrant lock would deadlock those paths or force them
 * to stay unlocked, which is how the overwrite races happened.
 */
export async function withPositionLock<T>(positionId: string, fn: () => Promise<T>): Promise<T> {
  const context = lockContext.getStore();
  if (context?.held.has(positionId)) return fn();
  return withSharedStoreLock(async () => {
    const previous = positionLocks.get(positionId) ?? Promise.resolve();
    const run = previous.then(
      () => lockContext.run({ held: new Set([...(lockContext.getStore()?.held ?? []), positionId]), sharedHeld: true }, fn),
      () => lockContext.run({ held: new Set([...(lockContext.getStore()?.held ?? []), positionId]), sharedHeld: true }, fn),
    );
    positionLocks.set(positionId, run);
    try {
      return await run;
    } finally {
      if (positionLocks.get(positionId) === run) positionLocks.delete(positionId);
    }
  });
}

// --- Load, legacy migration, journal recovery ---

async function migrateLegacyPositions(stored: CreditPosition[]): Promise<void> {
  const storedIds = new Set(stored.map((p) => p.id));
  for (const pos of stored) {
    const canonical = canonicalVaultRef(pos.vaultRef);
    const demo = Boolean(pos.demo) || isDemoVault(canonical);
    const normalized: CreditPosition = {
      ...normalizeCreditPosition(pos),
      vaultRef: canonical,
      ...(pos.ownershipAddress ? { ownershipAddress: canonicalVaultRef(pos.ownershipAddress) } : {}),
      ...(demo ? { demo: true } : {}),
    };
    if (demo && pos.id !== "pos_demo_01" && !pos.id.startsWith("pos_demo_")) {
      // Legacy shared demo position, including the uppercase-spelling bypass
      // that escaped per-visitor scoping. Quarantine it under an id no
      // session can be issued for, frozen, with its receipts preserved for
      // admin audit. Visitors reconnect into their own per-visitor scope.
      const quarantineId = `pos_quarantine_${createHash("sha256").update(pos.id, "utf8").digest("hex").slice(0, 24)}`;
      const quarantined: CreditPosition = {
        ...normalized,
        id: quarantineId,
        state: pos.state === "EXITED" ? "EXITED" : "FROZEN",
      };
      await db.renamePosition(pos.id, quarantined);
      positions.set(quarantineId, structuredClone(quarantined));
      continue;
    }
    if (!demo && canonical !== pos.vaultRef && pos.id === positionIdForVault(pos.vaultRef)) {
      const canonicalId = positionIdForVault(canonical);
      if (storedIds.has(canonicalId)) {
        // Both spellings accumulated state. Keep the canonical record live
        // and quarantine the case-variant record frozen rather than merging
        // two debts by guesswork.
        const quarantineId = `pos_quarantine_${createHash("sha256").update(pos.id, "utf8").digest("hex").slice(0, 24)}`;
        const quarantined: CreditPosition = {
          ...normalized,
          id: quarantineId,
          state: pos.state === "EXITED" ? "EXITED" : "FROZEN",
        };
        await db.renamePosition(pos.id, quarantined);
        positions.set(quarantineId, structuredClone(quarantined));
      } else {
        const renamed: CreditPosition = { ...normalized, id: canonicalId };
        await db.renamePosition(pos.id, renamed);
        positions.set(canonicalId, structuredClone(renamed));
      }
      continue;
    }
    if (JSON.stringify(normalized) !== JSON.stringify(pos)) {
      await db.savePosition(normalized);
    }
    positions.set(pos.id, structuredClone(normalized));
  }
}

/**
 * Reconcile write-ahead journal entries left by a crash.
 *
 * An entry whose commit provably landed (position nonce advanced past the
 * journal nonce, or an ALLOW receipt carries the broadcast hash) is cleared.
 * Anything else may or may not have broadcast, so the position is frozen, a
 * reconciliation receipt is recorded, the idempotency fingerprint is bound
 * to that receipt, and the entry is kept as RECONCILE_REQUIRED: new live
 * transitions on the position are refused until an operator reconciles or
 * resets. The one outcome this prevents is a blind second broadcast.
 */
async function recoverJournals(): Promise<void> {
  const journals = await db.listJournals();
  for (const entry of journals) {
    if (entry.status === "RECONCILE_REQUIRED") continue;
    const pos = positions.get(entry.positionId);
    if (!pos) {
      await db.updateJournal({ ...entry, status: "RECONCILE_REQUIRED", updatedAt: new Date().toISOString() });
      continue;
    }
    if (pos.nonce > entry.nonce) {
      await db.deleteJournal(entry.id);
      continue;
    }
    const receipts = await db.getReceipts(pos.id, { limit: 500 });
    const committed = entry.txHash
      ? receipts.find((r) => r.result === "ALLOW" && r.transitionRef?.includes(entry.txHash!))
      : undefined;
    if (committed) {
      await db.deleteJournal(entry.id);
      continue;
    }
    const transitionRef = `satvm:live:reconcile:${entry.txHash ?? entry.id}`;
    const existing = receipts.find((r) => r.transitionRef === transitionRef);
    const frozen: CreditPosition = { ...pos, state: pos.state === "EXITED" ? "EXITED" : "FROZEN" };
    const receipt =
      existing ??
      createReceipt({
        id: createReceiptId(),
        positionId: pos.id,
        action: entry.action,
        requestedAmount: entry.amount,
        previousState: pos.state,
        result: "DENY",
        reason:
          "Broadcast outcome unknown after restart; the write-ahead journal had no matching commit, " +
          "so the position is frozen pending reconciliation instead of re-broadcasting",
        resultingState: frozen.state,
        transitionRef,
        createdAt: new Date().toISOString(),
      });
    if (existing) {
      await db.savePosition(frozen);
    } else {
      await db.commitTransition(frozen, receipt);
    }
    positions.set(pos.id, structuredClone(frozen));
    await db.rememberProcessedDraw(entry.fingerprint, receipt);
    await db.updateJournal({ ...entry, status: "RECONCILE_REQUIRED", updatedAt: new Date().toISOString() });
  }
}

async function ensureLoaded(): Promise<void> {
  if (!loadPromise) {
    loadPromise = (async () => {
      const stored = await db.listPositions();
      if (stored.length === 0) {
        // Live mode starts with an empty ledger. Seeding a demo row here
        // used to copy TACHI_VAULT_REF onto pos_demo_01 with no restore pin.
        if (!env.liveEnabled()) {
          const seed = seedDemoPosition();
          await db.savePosition(seed);
          positions.set(seed.id, structuredClone(seed));
        }
      } else {
        await migrateLegacyPositions(stored);
      }
      await recoverJournals();
      const pruned = await db.pruneDemoPositions();
      for (const id of pruned) positions.delete(id);
    })().catch((error) => {
      loadPromise = null;
      positions.clear();
      throw error;
    });
  }
  await loadPromise;
}

/**
 * Stable idempotency key for a transition attempt. Time-independent, so a
 * retried signed request returns the original receipt. The signer public key
 * is folded in rather than the raw signature bytes, because BIP-340 signing
 * is randomized and re-signing would otherwise defeat idempotency.
 */
export function transitionFingerprint(
  positionId: string,
  action: Action,
  amount: number,
  nonce: number,
  signerPublicKey?: string,
): string {
  const base = `${positionId}:${action}:${amount}:${nonce}`;
  if (!signerPublicKey) return base;
  return `${base}:${createHash("sha256").update(signerPublicKey.toLowerCase(), "utf8").digest("hex").slice(0, 16)}`;
}

// --- Positions ---

export async function getPosition(positionId: string): Promise<CreditPosition | null> {
  await ensureLoaded();
  const pos = positions.get(positionId);
  return pos ? structuredClone(normalizeCreditPosition(pos)) : null;
}

export class PositionNotFoundError extends Error {
  constructor(positionId: string) {
    super(`Unknown position: ${positionId}`);
    this.name = "PositionNotFoundError";
  }
}

export async function requirePosition(positionId: string): Promise<CreditPosition> {
  const pos = await getPosition(positionId);
  if (!pos) throw new PositionNotFoundError(positionId);
  return pos;
}

export async function listPositions(page?: PageOptions): Promise<CreditPosition[]> {
  await ensureLoaded();
  const all = [...positions.values()].sort((a, b) => a.id.localeCompare(b.id));
  const normalized = all.map((entry) => normalizeCreditPosition(entry));
  if (!page) return structuredClone(normalized);
  const limit = Math.min(Math.max(page.limit ?? 100, 1), 500);
  const offset = Math.max(page.offset ?? 0, 0);
  return structuredClone(normalized.slice(offset, offset + limit));
}

export async function countPositions(): Promise<number> {
  await ensureLoaded();
  return positions.size;
}

export async function savePosition(next: CreditPosition): Promise<CreditPosition> {
  const canonical: CreditPosition = {
    ...next,
    vaultRef: canonicalVaultRef(next.vaultRef),
    ...(next.ownershipAddress ? { ownershipAddress: canonicalVaultRef(next.ownershipAddress) } : {}),
  };
  return withPositionLock(canonical.id, async () => {
    await ensureLoaded();
    const saved = await db.savePosition(canonical);
    positions.set(canonical.id, structuredClone(saved));
    return structuredClone(saved);
  });
}

// --- Receipts (db is the single source of truth) ---

export async function getReceipts(positionId?: string, page?: PageOptions): Promise<DecisionReceipt[]> {
  await ensureLoaded();
  return db.getReceipts(positionId, page);
}

export async function countReceipts(positionId?: string): Promise<number> {
  await ensureLoaded();
  return db.countReceipts(positionId);
}

export async function addReceipt(receipt: DecisionReceipt): Promise<void> {
  return withPositionLock(receipt.positionId, async () => {
    await ensureLoaded();
    await db.addReceipt(receipt);
  });
}

/**
 * Record an approved transition: the new position state, its receipt, and
 * the write-ahead journal cleanup land together in one backend step.
 */
export async function commitTransition(
  position: CreditPosition,
  receipt: DecisionReceipt,
  journalId?: string,
): Promise<void> {
  return withPositionLock(position.id, async () => {
    await ensureLoaded();
    await db.commitTransition(position, receipt, journalId);
    positions.set(position.id, structuredClone(position));
  });
}

// --- Idempotency ---

export async function getProcessedDraw(fingerprint: string): Promise<DecisionReceipt | undefined> {
  await ensureLoaded();
  return db.getProcessedDraw(fingerprint);
}

export async function rememberProcessedDraw(fingerprint: string, receipt: DecisionReceipt): Promise<void> {
  return withPositionLock(receipt.positionId, async () => {
    await ensureLoaded();
    await db.rememberProcessedDraw(fingerprint, receipt);
  });
}

/**
 * Clear a journaled transition after reconciliation proves its broadcast
 * definitively failed. Without this, an ambiguous DENY entry blocks the
 * same signed retry forever even though nothing ever landed on chain.
 */
export async function forgetProcessedDraw(fingerprint: string): Promise<void> {
  await ensureLoaded();
  await db.forgetProcessedDraw(fingerprint);
}

// --- Proofs ---

export async function setProof(positionId: string, proof: LoanHealthProof): Promise<void> {
  return withPositionLock(positionId, async () => {
    await ensureLoaded();
    // Re-read inside the lock: writing back a snapshot taken before a
    // concurrent commit would overwrite that commit debt and nonce.
    const current = positions.get(positionId);
    if (!current) throw new PositionNotFoundError(positionId);
    const next: CreditPosition = { ...structuredClone(current), latestProof: proof };
    await db.savePosition(next);
    await db.saveProof(proof);
    positions.set(positionId, structuredClone(next));
  });
}

/** Archive a proof artifact without touching position state (audit trail). */
export async function archiveProof(proof: LoanHealthProof): Promise<void> {
  return withSharedStoreLock(async () => {
    await ensureLoaded();
    await db.saveProof(proof);
  });
}

// --- Connect / reset ---

/**
 * Connect a vault: create its position or RESTORE the existing one, under
 * the position lock so a reconnect cannot overwrite a concurrent commit.
 */
export async function connectVault(
  vaultRef: string,
  collateralSats: number,
  proof?: LoanHealthProof,
  options: {
    positionId?: string;
    ownershipAddress?: string;
    demo?: boolean;
    sessionPublicKey?: string;
    /** Hash of the connecting session key; pinned if none is pinned yet. */
    restoreKeyHash?: string;
    /** Caller proved bound ownership (or admin): rotate the restore pin. */
    rotateRestoreKey?: boolean;
    collateralBasis?: CollateralBasis;
  } = {},
): Promise<CreditPosition> {
  const canonical = canonicalVaultRef(vaultRef);
  const id = options.positionId ?? positionIdForVault(canonical);
  return withPositionLock(id, async () => {
    await ensureLoaded();

    // Adopt a per-visitor demo position created under the uppercase spelling
    // before canonicalization existed, instead of orphaning its debt.
    if (options.demo && options.sessionPublicKey && !positions.has(id)) {
      const legacyId = `pos_demo_${createHash("sha256").update(`${canonical.toUpperCase()}:${options.sessionPublicKey.toLowerCase()}`, "utf8").digest("hex").slice(0, 32)}`;
      const legacy = legacyId !== id ? positions.get(legacyId) : undefined;
      if (legacy) {
        const renamed: CreditPosition = { ...structuredClone(legacy), id, vaultRef: canonical, demo: true };
        await db.renamePosition(legacyId, renamed);
        positions.delete(legacyId);
        positions.set(id, structuredClone(renamed));
      }
    }

    const existing = positions.get(id);
    if (existing) {
      const next: CreditPosition = structuredClone(existing);
      if (collateralSats > 0 || env.liveEnabled()) {
        next.collateralSats = collateralSats;
        const derived = calculateCreditLimit(collateralSats);
        next.creditLimitUnits = derived;
        if (next.debtUnits > derived && next.state !== "EXITED") {
          next.state = "FROZEN";
        }
      }
      if (proof) next.latestProof = proof;
      if (options.ownershipAddress && !next.ownershipAddress) {
        next.ownershipAddress = canonicalVaultRef(options.ownershipAddress);
      }
      // Restore pin: first connect wins, so a later debt-free visitor cannot
      // seize the restore credential; only a bound-ownership connect (the
      // caller sets rotateRestoreKey) may replace it. The drawing session
      // re-pins on ALLOW in the draw route, covering an owner whose first
      // connect raced a stranger's.
      if (options.restoreKeyHash && (!next.restoreKeyHash || options.rotateRestoreKey)) {
        next.restoreKeyHash = options.restoreKeyHash;
      }
      if (options.collateralBasis) next.collateralBasis = options.collateralBasis;
      if (options.demo) next.demo = true;
      next.vaultRef = canonical;
      const saved = await db.savePosition(next);
      positions.set(id, structuredClone(saved));
      return structuredClone(saved);
    }

    if (positions.size >= MAX_POSITIONS) {
      const pruned = await db.pruneDemoPositions(0);
      for (const prunedId of pruned) positions.delete(prunedId);
      if (positions.size >= MAX_POSITIONS) throw new PositionCapacityError();
    }

    const collateral = collateralSats > 0 ? collateralSats : env.liveEnabled() ? 0 : 5000;
    const fresh: CreditPosition = {
      id,
      vaultRef: canonical,
      collateralSats: collateral,
      debtUnits: 0,
      principalUnits: 0,
      accruedInterestUnits: 0,
      totalDebtUnits: 0,
      issuedCreditUnits: 0,
      creditUnit: "dbSTRC",
      creditLimitUnits: calculateCreditLimit(collateral),
      minHealthBps: env.minHealthBps(),
      state: "COLLATERALIZED",
      latestProof: proof ?? fixtureProof("healthy", { positionId: id, collateralRef: canonical }),
      exitStatus: "LOCKED",
      drawCount: 0,
      nonce: 0,
      ...(options.ownershipAddress ? { ownershipAddress: canonicalVaultRef(options.ownershipAddress) } : {}),
      ...(options.restoreKeyHash ? { restoreKeyHash: options.restoreKeyHash } : {}),
      collateralBasis: options.collateralBasis ?? "modeled",
      ...(options.demo ? { demo: true } : {}),
    };
    const saved = await db.savePosition(fresh);
    positions.set(id, structuredClone(saved));
    if (options.demo) {
      const pruned = await db.pruneDemoPositions();
      for (const prunedId of pruned) {
        if (prunedId !== id) positions.delete(prunedId);
      }
    }
    return structuredClone(saved);
  });
}

/**
 * Admin/demo only: wipe every position and receipt back to the seeded demo.
 * Takes the store lock exclusively, so it waits for in-flight transitions
 * and blocks new mutations until the wipe and reseed have landed.
 */
export async function resetStore(): Promise<CreditPosition> {
  if (lockContext.getStore()?.sharedHeld) {
    throw new Error("resetStore cannot run inside a position lock");
  }
  const release = await storeLock.acquireExclusive();
  try {
    await ensureLoaded();
    positions.clear();
    await db.reset();
    loadPromise = null;
    await ensureLoaded();
    const seed = positions.get("pos_demo_01") ?? seedDemoPosition();
    return structuredClone(seed);
  } finally {
    release();
  }
}

// --- Seen transactions and write-ahead journal ---

export async function getSeenTx(fingerprint: string): Promise<SeenTxRecord | undefined> {
  await ensureLoaded();
  return db.getSeenTx(fingerprint);
}

export async function rememberSeenTx(record: SeenTxRecord): Promise<void> {
  return withSharedStoreLock(async () => {
    await ensureLoaded();
    await db.rememberSeenTx(record);
  });
}

/** Atomic pre-broadcast claim; see StorageBackend.claimSeenTx. */
export async function claimSeenTx(record: SeenTxRecord): Promise<SeenTxRecord | null> {
  return withSharedStoreLock(async () => {
    await ensureLoaded();
    return db.claimSeenTx(record);
  });
}

export function journalIdForFingerprint(fingerprint: string): string {
  return createHash("sha256").update(fingerprint, "utf8").digest("hex");
}

/** Atomic write-ahead journal insert; see StorageBackend.prepareJournal. */
export async function prepareTransitionJournal(
  entry: TransitionJournalEntry,
): Promise<TransitionJournalEntry | null> {
  return withSharedStoreLock(async () => {
    await ensureLoaded();
    return db.prepareJournal(entry);
  });
}

export async function updateTransitionJournal(entry: TransitionJournalEntry): Promise<void> {
  return withSharedStoreLock(async () => {
    await ensureLoaded();
    await db.updateJournal(entry);
  });
}

export async function deleteTransitionJournal(id: string): Promise<void> {
  return withSharedStoreLock(async () => {
    await ensureLoaded();
    await db.deleteJournal(id);
  });
}

export async function listTransitionJournals(page?: PageOptions): Promise<TransitionJournalEntry[]> {
  await ensureLoaded();
  return db.listJournals(page);
}

export async function countTransitionJournals(): Promise<number> {
  await ensureLoaded();
  return db.countJournals();
}

export async function getPendingReceipts(page?: PageOptions): Promise<DecisionReceipt[]> {
  await ensureLoaded();
  return db.getPendingReceipts(page);
}

export async function countPendingReceipts(): Promise<number> {
  await ensureLoaded();
  return db.countPendingReceipts();
}

export async function listFrozenPositions(page?: PageOptions): Promise<CreditPosition[]> {
  await ensureLoaded();
  return db.listFrozenPositions(page);
}

export async function countFrozenPositions(): Promise<number> {
  await ensureLoaded();
  return db.countFrozenPositions();
}

export async function getTransitionJournal(id: string): Promise<TransitionJournalEntry | null> {
  const journals = await listTransitionJournals();
  return journals.find((entry) => entry.id === id) ?? null;
}

/** Unresolved journal entries blocking new live transitions on a position. */
export async function blockingJournals(positionId: string): Promise<TransitionJournalEntry[]> {
  const journals = await listTransitionJournals();
  return journals.filter((entry) => entry.positionId === positionId && entry.status === "RECONCILE_REQUIRED");
}
