import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  CreditPosition,
  DecisionReceipt,
  LoanHealthProof,
  SeenTxRecord,
  TransitionJournalEntry,
} from "../domain/types";
import { fixtureProof } from "../proofs/fixtures";
import { env } from "../config/env";
import { canonicalVaultRef } from "../wallet/address";
import { isDemoVault } from "../demo";
// Safe to import statically: sqlite.ts only loads node:sqlite lazily at first use,
// so JSON-mode deployments never touch the sqlite module.
import { SqliteStorageRepository } from "./sqlite";

/**
 * Storage backend contract. Two implementations ship:
 * - `StorageRepository` (JSON file; single instance)
 * - `SqliteStorageRepository` (node:sqlite; durable, transactional)
 * Both are awaited before decisions are returned; see docs/deployment.md.
 *
 * Durable default: sqlite whenever a deployment declares durable storage
 * (DATA_DIR set in production, as the Docker image and fly.toml do) or live
 * mode is armed. The JSON backend remains for local fixture rehearsal and
 * ephemeral demos, where it now fails closed instead of wiping or acking
 * writes it could not persist.
 */

export interface PageOptions {
  limit?: number;
  offset?: number;
}

export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 500;
/** Hard caps so no collection can grow without bound. */
export const MAX_POSITIONS = 10_000;
export const MAX_DEMO_POSITIONS = 1_000;
export const MAX_PROCESSED_DRAWS = 10_000;
export const MAX_PROOFS = 1_000;
export const MAX_SEEN_TXS = 10_000;
/**
 * Receipts are pruned oldest-DENY-first beyond this cap. ALLOW receipts and
 * pending/reconcile receipts are never pruned: they are the audit trail for
 * money movement and unresolved broadcasts. DENY receipts are written on
 * every refused attempt, so without pruning a spammer grows the store
 * without bound.
 */
export const MAX_RECEIPTS = 20_000;
/**
 * Write-ahead journals are unresolved-broadcast evidence and are never
 * pruned; instead new journal preparation fails closed at the cap, before
 * broadcast, until an operator resolves entries via /api/admin/pending.
 */
export const MAX_JOURNAL_ENTRIES = 10_000;

export class PositionCapacityError extends Error {
  constructor() {
    super(`Position capacity reached (${MAX_POSITIONS}); refusing to create another position`);
    this.name = "PositionCapacityError";
  }
}

/** Pending/reconcile receipts are operator evidence; pruning never touches them. */
export function isPendingOrReconcileReceipt(receipt: DecisionReceipt): boolean {
  return Boolean(
    receipt.transitionRef?.includes(":pending:") || receipt.transitionRef?.includes(":reconcile:"),
  );
}

export function normalizePage(page?: PageOptions): { limit: number; offset: number } {
  const limit = Number.isInteger(page?.limit) ? Math.min(Math.max(page!.limit!, 1), MAX_PAGE_LIMIT) : DEFAULT_PAGE_LIMIT;
  const offset = Number.isInteger(page?.offset) ? Math.max(page!.offset!, 0) : 0;
  return { limit, offset };
}

export interface StorageBackend {
  getPosition(positionId: string): Promise<CreditPosition | null>;
  getPositionByVault(vaultRef: string): Promise<CreditPosition | null>;
  listPositions(page?: PageOptions): Promise<CreditPosition[]>;
  countPositions(): Promise<number>;
  savePosition(position: CreditPosition): Promise<CreditPosition>;
  /** Delete a position and every record scoped to it (demo pruning, quarantine). */
  deletePositionCascade(positionId: string): Promise<void>;
  /** Re-key a position and every record scoped to it, atomically. */
  renamePosition(oldId: string, position: CreditPosition): Promise<void>;
  getReceipts(positionId?: string, page?: PageOptions): Promise<DecisionReceipt[]>;
  countReceipts(positionId?: string): Promise<number>;
  addReceipt(receipt: DecisionReceipt): Promise<void>;
  /**
   * Persist a position update and its receipt as one atomic step, optionally
   * clearing the write-ahead journal entry for the same transition in the
   * same step, so a crash can never leave a committed transition looking
   * uncommitted to recovery.
   */
  commitTransition(position: CreditPosition, receipt: DecisionReceipt, journalId?: string): Promise<void>;
  getProcessedDraw(fingerprint: string): Promise<DecisionReceipt | undefined>;
  getAllProcessedDraws(): Promise<Record<string, DecisionReceipt>>;
  rememberProcessedDraw(fingerprint: string, receipt: DecisionReceipt): Promise<void>;
  /**
   * Drop a journaled transition. Only for a pending entry whose broadcast
   * reconciliation definitively failed: the transition never landed, so a
   * fresh retry with the same fingerprint must be allowed to proceed.
   */
  forgetProcessedDraw(fingerprint: string): Promise<void>;
  saveProof(proof: LoanHealthProof): Promise<void>;
  getSeenTx(fingerprint: string): Promise<SeenTxRecord | undefined>;
  rememberSeenTx(record: SeenTxRecord): Promise<void>;
  /**
   * Atomically claim a txHex fingerprint before broadcast. Returns null when
   * the claim was taken, or the existing record when another transition
   * already claimed these bytes. Check-and-set is one storage step, so two
   * concurrent transitions on different positions cannot both pass.
   */
  claimSeenTx(record: SeenTxRecord): Promise<SeenTxRecord | null>;
  /**
   * Atomically persist a write-ahead journal entry before broadcast.
   * Returns null when the entry was written, or the existing entry for the
   * same idempotency fingerprint.
   */
  prepareJournal(entry: TransitionJournalEntry): Promise<TransitionJournalEntry | null>;
  updateJournal(entry: TransitionJournalEntry): Promise<void>;
  deleteJournal(id: string): Promise<void>;
  listJournals(page?: PageOptions): Promise<TransitionJournalEntry[]>;
  countJournals(): Promise<number>;
  /** Receipts carrying a pending/reconcile transition ref, newest first, paged in storage. */
  getPendingReceipts(page?: PageOptions): Promise<DecisionReceipt[]>;
  countPendingReceipts(): Promise<number>;
  listFrozenPositions(page?: PageOptions): Promise<CreditPosition[]>;
  countFrozenPositions(): Promise<number>;
  /** Prune demo positions beyond the cap; returns the deleted position ids. */
  pruneDemoPositions(keep?: number): Promise<string[]>;
  reset(): Promise<void>;
  flush(): Promise<void>;
  writeError(): unknown;
}

export interface DatabaseState {
  positions: Record<string, CreditPosition>;
  receipts: DecisionReceipt[];
  processedDraws: Record<string, DecisionReceipt>;
  proofs: Record<string, LoanHealthProof>;
  seenTxs?: Record<string, SeenTxRecord>;
  journal?: Record<string, TransitionJournalEntry>;
}

function dataDir(): string {
  return process.env.DATA_DIR || path.join(process.cwd(), ".data");
}

function dbFile(): string {
  return path.join(dataDir(), "drawbound.json");
}

const FIXTURE_DEMO_VAULT_REF = "vault:taurus:signet:drawbound-demo";

/**
 * Fixture rehearsal seed. A live TACHI_VAULT_REF is a real funded vault, not
 * a demo fixture: copying it onto pos_demo_01 used to make a fresh live boot
 * look as if the showcase vault already had a position on record.
 */
function seedVaultRef(): string {
  const configured = process.env.TACHI_VAULT_REF?.trim();
  if (configured && isDemoVault(configured)) return canonicalVaultRef(configured);
  return FIXTURE_DEMO_VAULT_REF;
}

/** Live boots start empty; the first real connect creates the vault position. */
export function shouldSeedDemoPosition(): boolean {
  return !env.liveEnabled();
}

export function seedDemoPosition(): CreditPosition {
  return {
    id: "pos_demo_01",
    vaultRef: seedVaultRef(),
    collateralSats: 5000,
    debtUnits: 0,
    principalUnits: 0,
    accruedInterestUnits: 0,
    totalDebtUnits: 0,
    issuedCreditUnits: 0,
    creditUnit: "dbSTRC",
    creditLimitUnits: 500,
    minHealthBps: 12500,
    state: "COLLATERALIZED",
    latestProof: fixtureProof("healthy"),
    exitStatus: "LOCKED",
    drawCount: 0,
    nonce: 0,
    demo: true,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a parsed store before trusting it. Anything unexpected is
 * corruption, and corruption fails closed: the file is left exactly as found
 * for operator recovery instead of being silently replaced with seed state
 * (which used to erase every position, debt, and receipt without a trace).
 */
export function validateDatabaseState(parsed: unknown, source: string): DatabaseState {
  const corrupt = (detail: string): never => {
    throw new Error(`Corrupt DrawBound store at ${source}: ${detail}. Refusing to start from seed state; restore or repair the file.`);
  };
  if (!isRecord(parsed)) corrupt("top level is not an object");
  const state = parsed as Partial<DatabaseState>;
  if (state.positions !== undefined && !isRecord(state.positions)) corrupt("positions is not an object");
  for (const [id, position] of Object.entries(state.positions ?? {})) {
    if (!isRecord(position) || typeof position.id !== "string" || typeof position.vaultRef !== "string") {
      corrupt(`position ${id} is malformed`);
    }
  }
  if (state.receipts !== undefined && !Array.isArray(state.receipts)) corrupt("receipts is not an array");
  for (const receipt of state.receipts ?? []) {
    if (!isRecord(receipt) || typeof receipt.id !== "string" || typeof receipt.positionId !== "string") {
      corrupt("a receipt is malformed");
    }
  }
  for (const key of ["processedDraws", "proofs", "seenTxs", "journal"] as const) {
    if (state[key] !== undefined && !isRecord(state[key])) corrupt(`${key} is not an object`);
  }
  return {
    positions: state.positions ?? {},
    receipts: state.receipts ?? [],
    processedDraws: state.processedDraws ?? {},
    proofs: state.proofs ?? {},
    seenTxs: state.seenTxs ?? {},
    journal: state.journal ?? {},
  };
}

/** Drop the oldest entries of a record beyond `cap`, by an ISO timestamp field. */
function pruneRecord<T>(
  record: Record<string, T>,
  cap: number,
  timestampOf: (value: T) => string,
  protectKey?: string,
): void {
  const keys = Object.keys(record);
  if (keys.length <= cap) return;
  const ordered = keys
    .filter((key) => key !== protectKey)
    .sort((a, b) => timestampOf(record[a]).localeCompare(timestampOf(record[b])));
  for (const key of ordered.slice(0, keys.length - cap)) delete record[key];
}

/** Prune oldest DENY receipts beyond the cap, preserving ALLOW and pending/reconcile. */
export function pruneReceipts(state: DatabaseState, protectId?: string, cap: number = MAX_RECEIPTS): void {
  let excess = state.receipts.length - cap;
  if (excess <= 0) return;
  state.receipts = state.receipts.filter((receipt) => {
    if (excess <= 0) return true;
    if (receipt.id === protectId) return true;
    if (receipt.result !== "DENY" || isPendingOrReconcileReceipt(receipt)) return true;
    excess -= 1;
    return false;
  });
}

export class StorageRepository implements StorageBackend {
  private memoryState: DatabaseState;
  private loadPromise: Promise<void> | null = null;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private lastWriteError: unknown = null;
  private writeCounter = 0;

  constructor() {
    this.memoryState = {
      positions: { pos_demo_01: seedDemoPosition() },
      receipts: [],
      processedDraws: {},
      proofs: {},
      seenTxs: {},
      journal: {},
    };
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        let data: string;
        try {
          data = await fs.readFile(dbFile(), "utf-8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            // First boot: persist the seeded defaults. A write failure here
            // is surfaced, not acked as success.
            await this.save();
            return;
          }
          throw error;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch (error) {
          throw new Error(
            `Corrupt DrawBound store at ${dbFile()}: invalid JSON (${error instanceof Error ? error.message : "parse error"}). ` +
              "Refusing to start from seed state; restore or repair the file.",
          );
        }
        const validated = validateDatabaseState(parsed, dbFile());
        // An existing file with no positions is a real (emptied) store, not a
        // reason to resurrect the seed over it.
        this.memoryState = validated;
        if (Object.keys(this.memoryState.positions).length === 0 && shouldSeedDemoPosition()) {
          this.memoryState.positions = { pos_demo_01: seedDemoPosition() };
        }
      })().catch((error) => {
        // Fail closed, but let a later request retry once an operator has
        // repaired the file; the corrupt bytes are never overwritten.
        this.loadPromise = null;
        throw error;
      });
    }
    return this.loadPromise;
  }

  /** Write the whole state atomically and durably; errors throw to the caller. */
  private async save(): Promise<void> {
    try {
      await fs.mkdir(dataDir(), { recursive: true });
      this.writeCounter += 1;
      const tempPath = `${dbFile()}.tmp-${process.pid}-${this.writeCounter}`;
      const handle = await fs.open(tempPath, "w");
      try {
        await handle.writeFile(JSON.stringify(this.memoryState), "utf-8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tempPath, dbFile());
      // Fsync the directory so the rename itself survives a power loss.
      try {
        const dir = await fs.open(dataDir(), "r");
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      } catch {
        // Directory fsync is unsupported on some filesystems; the file fsync
        // and atomic rename above are the load-bearing parts.
      }
      this.lastWriteError = null;
    } catch (error) {
      this.lastWriteError = error;
      console.error("[storage] Failed to persist database state:", error);
      throw error;
    }
  }

  /**
   * Serialize every mutation through one queue: apply, persist, and only then
   * ack. A failed write rolls the in-memory state back to the pre-mutation
   * snapshot and the error reaches the caller, so memory, disk, and the HTTP
   * response can never disagree about whether a decision landed.
   */
  private mutate<T>(fn: (state: DatabaseState) => { value: T; changed: boolean }): Promise<T> {
    const run = this.mutationQueue.then(async () => {
      await this.ensureLoaded();
      const snapshot = structuredClone(this.memoryState);
      const { value, changed } = fn(this.memoryState);
      if (!changed) return value;
      try {
        await this.save();
      } catch (error) {
        this.memoryState = snapshot;
        throw error;
      }
      return value;
    });
    // One failed mutation must not poison the queue for every later one.
    this.mutationQueue = run.catch(() => undefined);
    return run;
  }

  async flush(): Promise<void> {
    await this.mutationQueue;
  }

  writeError(): unknown {
    return this.lastWriteError;
  }

  // --- Positions ---

  async getPosition(positionId: string): Promise<CreditPosition | null> {
    await this.ensureLoaded();
    const pos = this.memoryState.positions[positionId];
    return pos ? structuredClone(pos) : null;
  }

  async getPositionByVault(vaultRef: string): Promise<CreditPosition | null> {
    await this.ensureLoaded();
    const canonical = canonicalVaultRef(vaultRef);
    const pos = Object.values(this.memoryState.positions).find((p) => canonicalVaultRef(p.vaultRef) === canonical);
    return pos ? structuredClone(pos) : null;
  }

  async listPositions(page?: PageOptions): Promise<CreditPosition[]> {
    await this.ensureLoaded();
    const all = Object.values(this.memoryState.positions);
    if (!page) return structuredClone(all);
    const { limit, offset } = normalizePage(page);
    return structuredClone(all.slice(offset, offset + limit));
  }

  async countPositions(): Promise<number> {
    await this.ensureLoaded();
    return Object.keys(this.memoryState.positions).length;
  }

  async savePosition(position: CreditPosition): Promise<CreditPosition> {
    const canonical = { ...position, vaultRef: canonicalVaultRef(position.vaultRef) };
    return this.mutate((state) => {
      if (!state.positions[canonical.id] && Object.keys(state.positions).length >= MAX_POSITIONS) {
        throw new PositionCapacityError();
      }
      state.positions[canonical.id] = structuredClone(canonical);
      return { value: structuredClone(canonical), changed: true };
    });
  }

  async deletePositionCascade(positionId: string): Promise<void> {
    await this.mutate((state) => {
      delete state.positions[positionId];
      state.receipts = state.receipts.filter((r) => r.positionId !== positionId);
      for (const key of Object.keys(state.processedDraws)) {
        if (key.startsWith(`${positionId}:`)) delete state.processedDraws[key];
      }
      for (const [key, record] of Object.entries(state.seenTxs ?? {})) {
        if (record.positionId === positionId) delete state.seenTxs![key];
      }
      for (const [key, entry] of Object.entries(state.journal ?? {})) {
        if (entry.positionId === positionId) delete state.journal![key];
      }
      return { value: undefined, changed: true };
    });
  }

  async renamePosition(oldId: string, position: CreditPosition): Promise<void> {
    await this.mutate((state) => {
      delete state.positions[oldId];
      state.positions[position.id] = structuredClone(position);
      for (const receipt of state.receipts) {
        if (receipt.positionId === oldId) receipt.positionId = position.id;
      }
      for (const key of Object.keys(state.processedDraws)) {
        if (key.startsWith(`${oldId}:`)) {
          const receipt = state.processedDraws[key];
          receipt.positionId = position.id;
          state.processedDraws[`${position.id}:${key.slice(oldId.length + 1)}`] = receipt;
          delete state.processedDraws[key];
        }
      }
      for (const record of Object.values(state.seenTxs ?? {})) {
        if (record.positionId === oldId) record.positionId = position.id;
      }
      for (const entry of Object.values(state.journal ?? {})) {
        if (entry.positionId === oldId) entry.positionId = position.id;
      }
      return { value: undefined, changed: true };
    });
  }

  // --- Receipts ---

  async getReceipts(positionId?: string, page?: PageOptions): Promise<DecisionReceipt[]> {
    await this.ensureLoaded();
    const list = positionId
      ? this.memoryState.receipts.filter((r) => r.positionId === positionId)
      : this.memoryState.receipts;
    const newestFirst = structuredClone(list).reverse();
    if (!page) return newestFirst;
    const { limit, offset } = normalizePage(page);
    return newestFirst.slice(offset, offset + limit);
  }

  async countReceipts(positionId?: string): Promise<number> {
    await this.ensureLoaded();
    return positionId
      ? this.memoryState.receipts.filter((r) => r.positionId === positionId).length
      : this.memoryState.receipts.length;
  }

  async addReceipt(receipt: DecisionReceipt): Promise<void> {
    await this.mutate((state) => {
      state.receipts.push(structuredClone(receipt));
      pruneReceipts(state, receipt.id);
      return { value: undefined, changed: true };
    });
  }

  async commitTransition(position: CreditPosition, receipt: DecisionReceipt, journalId?: string): Promise<void> {
    await this.mutate((state) => {
      state.positions[position.id] = structuredClone(position);
      state.receipts.push(structuredClone(receipt));
      pruneReceipts(state, receipt.id);
      if (journalId) delete state.journal![journalId];
      return { value: undefined, changed: true };
    });
  }

  // --- Idempotency / Processed Draws ---

  async getProcessedDraw(fingerprint: string): Promise<DecisionReceipt | undefined> {
    await this.ensureLoaded();
    const r = this.memoryState.processedDraws[fingerprint];
    return r ? structuredClone(r) : undefined;
  }

  async getAllProcessedDraws(): Promise<Record<string, DecisionReceipt>> {
    await this.ensureLoaded();
    return structuredClone(this.memoryState.processedDraws);
  }

  async rememberProcessedDraw(fingerprint: string, receipt: DecisionReceipt): Promise<void> {
    await this.mutate((state) => {
      state.processedDraws[fingerprint] = structuredClone(receipt);
      // Idempotency records are pruned oldest-first beyond the cap. A pruned
      // replay still fails closed on the nonce check, because the position
      // nonce has long since advanced past the pruned request.
      pruneRecord(state.processedDraws, MAX_PROCESSED_DRAWS, (r) => r.createdAt, fingerprint);
      return { value: undefined, changed: true };
    });
  }

  async forgetProcessedDraw(fingerprint: string): Promise<void> {
    await this.mutate((state) => {
      delete state.processedDraws[fingerprint];
      return { value: undefined, changed: true };
    });
  }

  // --- Proofs ---

  async saveProof(proof: LoanHealthProof): Promise<void> {
    await this.mutate((state) => {
      state.proofs[proof.digest] = structuredClone(proof);
      pruneRecord(state.proofs, MAX_PROOFS, (p) => p.observedAt, proof.digest);
      return { value: undefined, changed: true };
    });
  }

  // --- Seen transactions and write-ahead journal ---

  async getSeenTx(fingerprint: string): Promise<SeenTxRecord | undefined> {
    await this.ensureLoaded();
    const r = this.memoryState.seenTxs?.[fingerprint];
    return r ? structuredClone(r) : undefined;
  }

  async rememberSeenTx(record: SeenTxRecord): Promise<void> {
    await this.mutate((state) => {
      state.seenTxs = state.seenTxs ?? {};
      state.seenTxs[record.fingerprint] = structuredClone(record);
      pruneRecord(state.seenTxs, MAX_SEEN_TXS, (r) => r.createdAt, record.fingerprint);
      return { value: undefined, changed: true };
    });
  }

  async claimSeenTx(record: SeenTxRecord): Promise<SeenTxRecord | null> {
    return this.mutate((state) => {
      state.seenTxs = state.seenTxs ?? {};
      const existing = state.seenTxs[record.fingerprint];
      if (existing) return { value: structuredClone(existing), changed: false };
      state.seenTxs[record.fingerprint] = structuredClone(record);
      pruneRecord(state.seenTxs, MAX_SEEN_TXS, (r) => r.createdAt, record.fingerprint);
      return { value: null, changed: true };
    });
  }

  async prepareJournal(entry: TransitionJournalEntry): Promise<TransitionJournalEntry | null> {
    return this.mutate((state) => {
      state.journal = state.journal ?? {};
      const existing = state.journal[entry.id];
      if (existing) return { value: structuredClone(existing), changed: false };
      if (Object.keys(state.journal).length >= MAX_JOURNAL_ENTRIES) {
        throw new Error(
          `Transition journal capacity reached (${MAX_JOURNAL_ENTRIES}); refusing to journal a new broadcast until an operator resolves pending entries`,
        );
      }
      state.journal[entry.id] = structuredClone(entry);
      return { value: null, changed: true };
    });
  }

  async updateJournal(entry: TransitionJournalEntry): Promise<void> {
    await this.mutate((state) => {
      state.journal = state.journal ?? {};
      state.journal[entry.id] = structuredClone(entry);
      return { value: undefined, changed: true };
    });
  }

  async deleteJournal(id: string): Promise<void> {
    await this.mutate((state) => {
      if (!state.journal?.[id]) return { value: undefined, changed: false };
      delete state.journal[id];
      return { value: undefined, changed: true };
    });
  }

  async listJournals(page?: PageOptions): Promise<TransitionJournalEntry[]> {
    await this.ensureLoaded();
    const all = Object.values(this.memoryState.journal ?? {}).sort((a, b) => a.id.localeCompare(b.id));
    if (!page) return structuredClone(all);
    const { limit, offset } = normalizePage(page);
    return structuredClone(all.slice(offset, offset + limit));
  }

  async countJournals(): Promise<number> {
    await this.ensureLoaded();
    return Object.keys(this.memoryState.journal ?? {}).length;
  }

  async getPendingReceipts(page?: PageOptions): Promise<DecisionReceipt[]> {
    await this.ensureLoaded();
    const pending = this.memoryState.receipts.filter(isPendingOrReconcileReceipt).reverse();
    if (!page) return structuredClone(pending);
    const { limit, offset } = normalizePage(page);
    return structuredClone(pending.slice(offset, offset + limit));
  }

  async countPendingReceipts(): Promise<number> {
    await this.ensureLoaded();
    return this.memoryState.receipts.filter(isPendingOrReconcileReceipt).length;
  }

  async listFrozenPositions(page?: PageOptions): Promise<CreditPosition[]> {
    await this.ensureLoaded();
    const frozen = Object.values(this.memoryState.positions)
      .filter((position) => position.state === "FROZEN")
      .sort((a, b) => a.id.localeCompare(b.id));
    if (!page) return structuredClone(frozen);
    const { limit, offset } = normalizePage(page);
    return structuredClone(frozen.slice(offset, offset + limit));
  }

  async countFrozenPositions(): Promise<number> {
    await this.ensureLoaded();
    return Object.values(this.memoryState.positions).filter((position) => position.state === "FROZEN").length;
  }

  async pruneDemoPositions(keep = MAX_DEMO_POSITIONS): Promise<string[]> {
    return this.mutate((state) => {
      const demoIds = Object.values(state.positions)
        .filter((p) => (p.demo || isDemoVault(p.vaultRef)) && p.id !== "pos_demo_01")
        .map((p) => p.id);
      if (demoIds.length <= keep) return { value: [] as string[], changed: false };
      // Oldest by insertion order first; demo state is rehearsal data.
      const doomed = demoIds.slice(0, demoIds.length - keep);
      for (const id of doomed) {
        delete state.positions[id];
        state.receipts = state.receipts.filter((r) => r.positionId !== id);
        for (const key of Object.keys(state.processedDraws)) {
          if (key.startsWith(`${id}:`)) delete state.processedDraws[key];
        }
      }
      return { value: doomed, changed: true };
    });
  }

  // --- State Reset (admin/demo only; route is token-gated) ---

  async reset(): Promise<void> {
    await this.mutate((state) => {
      state.positions = shouldSeedDemoPosition() ? { pos_demo_01: seedDemoPosition() } : {};
      state.receipts = [];
      state.processedDraws = {};
      state.proofs = {};
      state.seenTxs = {};
      state.journal = {};
      return { value: undefined, changed: true };
    });
  }
}

function createBackend(): StorageBackend {
  if (env.storageBackend() === "sqlite") {
    return new SqliteStorageRepository();
  }
  return new StorageRepository();
}

export const db: StorageBackend = createBackend();
