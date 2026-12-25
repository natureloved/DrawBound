import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  CreditPosition,
  DecisionReceipt,
  LoanHealthProof,
  SeenTxRecord,
  TransitionJournalEntry,
} from "../domain/types";
import {
  MAX_DEMO_POSITIONS,
  MAX_JOURNAL_ENTRIES,
  MAX_POSITIONS,
  MAX_RECEIPTS,
  PositionCapacityError,
  MAX_PROCESSED_DRAWS,
  MAX_PROOFS,
  MAX_SEEN_TXS,
  normalizePage,
  seedDemoPosition,
  shouldSeedDemoPosition,
  validateDatabaseState,
  type PageOptions,
} from "./storage";
import { canonicalVaultRef } from "../wallet/address";
import { isDemoVault } from "../demo";

/**
 * SQLite storage backend (Node 24 built-in `node:sqlite`, zero dependencies).
 *
 * The durable default for any deployment that declares durable storage
 * (Docker/Fly set DB_BACKEND=sqlite and mount DATA_DIR). Records are stored
 * as JSON documents inside normal tables, the schema stays flexible while
 * SQL provides durability, atomic transactions, and indexed lookups. On
 * first open, an existing JSON store (drawbound.json) in the same DATA_DIR
 * is imported automatically and renamed to drawbound.json.imported, so
 * switching backends never loses state. A corrupt JSON store fails closed:
 * it is neither seeded over nor archived away.
 */

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

function dataDir(): string {
  return process.env.DATA_DIR || path.join(process.cwd(), ".data");
}

function dbFile(): string {
  return path.join(dataDir(), "drawbound.db");
}

function jsonFile(): string {
  return path.join(dataDir(), "drawbound.json");
}

export class SqliteStorageRepository {
  private openPromise: Promise<DatabaseSyncLike> | null = null;

  private async open(): Promise<DatabaseSyncLike> {
    if (!this.openPromise) {
      this.openPromise = (async () => {
        const { DatabaseSync } = await import("node:sqlite");
        await fs.mkdir(dataDir(), { recursive: true });
        const database = new DatabaseSync(dbFile()) as unknown as DatabaseSyncLike;
        database.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = FULL;
          CREATE TABLE IF NOT EXISTS positions (id TEXT PRIMARY KEY, json TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS receipts (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT NOT NULL UNIQUE,
            position_id TEXT NOT NULL,
            json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS receipts_position ON receipts (position_id, seq);
          CREATE TABLE IF NOT EXISTS processed_draws (fingerprint TEXT PRIMARY KEY, json TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS proofs (digest TEXT PRIMARY KEY, json TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS seen_txs (fingerprint TEXT PRIMARY KEY, json TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS transition_journal (id TEXT PRIMARY KEY, position_id TEXT NOT NULL, json TEXT NOT NULL);
        `);
        await this.migrateFromJson(database);
        return database;
      })().catch((error) => {
        // Fail closed on every request until an operator repairs the store;
        // a later request may retry after the repair.
        this.openPromise = null;
        throw error;
      });
    }
    return this.openPromise;
  }

  /** One-time import of a legacy JSON store; the file is archived after import. */
  private async migrateFromJson(database: DatabaseSyncLike): Promise<void> {
    const positionCount = (database.prepare("SELECT COUNT(*) AS n FROM positions").get() as { n: number }).n;
    if (positionCount > 0) return;
    let raw: string;
    try {
      raw = await fs.readFile(jsonFile(), "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        await this.seedIfEmpty(database);
        return;
      }
      throw error;
    }
    // Corrupt legacy state is an operator problem, not a fresh start: throw
    // before seeding or archiving so no position or receipt is silently lost.
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Corrupt DrawBound store at ${jsonFile()}: invalid JSON (${error instanceof Error ? error.message : "parse error"}). ` +
          "Refusing to migrate or seed over it; restore or repair the file.",
      );
    }
    const state = validateDatabaseState(parsed, jsonFile());
    this.transaction(database, () => {
      const putPosition = database.prepare("INSERT OR REPLACE INTO positions (id, json) VALUES (?, ?)");
      for (const position of Object.values(state.positions)) putPosition.run(position.id, JSON.stringify(position));
      const putReceipt = database.prepare("INSERT OR REPLACE INTO receipts (id, position_id, json) VALUES (?, ?, ?)");
      for (const receipt of state.receipts) putReceipt.run(receipt.id, receipt.positionId, JSON.stringify(receipt));
      const putDraw = database.prepare("INSERT OR REPLACE INTO processed_draws (fingerprint, json) VALUES (?, ?)");
      for (const [fingerprint, receipt] of Object.entries(state.processedDraws)) putDraw.run(fingerprint, JSON.stringify(receipt));
      const putProof = database.prepare("INSERT OR REPLACE INTO proofs (digest, json) VALUES (?, ?)");
      for (const [digest, proof] of Object.entries(state.proofs)) putProof.run(digest, JSON.stringify(proof));
      const putSeen = database.prepare("INSERT OR REPLACE INTO seen_txs (fingerprint, json) VALUES (?, ?)");
      for (const [fingerprint, record] of Object.entries(state.seenTxs ?? {})) putSeen.run(fingerprint, JSON.stringify(record));
      const putJournal = database.prepare("INSERT OR REPLACE INTO transition_journal (id, position_id, json) VALUES (?, ?, ?)");
      for (const [id, entry] of Object.entries(state.journal ?? {})) putJournal.run(id, entry.positionId, JSON.stringify(entry));
    });
    await this.seedIfEmpty(database);
    await fs.rename(jsonFile(), `${jsonFile()}.imported`);
    console.log("[storage] Migrated JSON store into SQLite; archived as drawbound.json.imported");
  }

  private async seedIfEmpty(database: DatabaseSyncLike): Promise<void> {
    const positionCount = (database.prepare("SELECT COUNT(*) AS n FROM positions").get() as { n: number }).n;
    if (positionCount > 0) return;
    if (!shouldSeedDemoPosition()) return;
    const seed = seedDemoPosition();
    database.prepare("INSERT OR REPLACE INTO positions (id, json) VALUES (?, ?)").run(seed.id, JSON.stringify(seed));
  }

  private transaction<T>(database: DatabaseSyncLike, fn: () => T): T {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  /** Prune a key/json table to its cap, oldest timestamp first. */
  private pruneTable<T>(
    database: DatabaseSyncLike,
    table: "processed_draws" | "proofs" | "seen_txs",
    keyColumn: string,
    cap: number,
    timestampOf: (parsed: T) => string,
    protectKey?: string,
  ): void {
    const count = (database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    if (count <= cap) return;
    const rows = database.prepare(`SELECT ${keyColumn} AS k, json FROM ${table}`).all() as Array<{ k: string; json: string }>;
    const ordered = rows
      .filter((row) => row.k !== protectKey)
      .sort((a, b) => timestampOf(JSON.parse(a.json) as T).localeCompare(timestampOf(JSON.parse(b.json) as T)));
    const remove = database.prepare(`DELETE FROM ${table} WHERE ${keyColumn} = ?`);
    for (const row of ordered.slice(0, count - cap)) remove.run(row.k);
  }

  /**
   * Prune oldest DENY receipts beyond the cap. ALLOW and pending/reconcile
   * receipts are preserved (audit trail / operator evidence); the JSON
   * document check mirrors isPendingOrReconcileReceipt in storage.ts.
   */
  private pruneReceipts(database: DatabaseSyncLike, protectId?: string): void {
    const count = (database.prepare("SELECT COUNT(*) AS n FROM receipts").get() as { n: number }).n;
    const excess = count - MAX_RECEIPTS;
    if (excess <= 0) return;
    database
      .prepare(
        `DELETE FROM receipts WHERE seq IN (
           SELECT seq FROM receipts
           WHERE id != ?
             AND json LIKE '%"result":"DENY"%'
             AND json NOT LIKE '%:pending:%'
             AND json NOT LIKE '%:reconcile:%'
           ORDER BY seq ASC LIMIT ?
         )`,
      )
      .run(protectId ?? "", excess);
  }

  // --- Positions ---

  async getPosition(positionId: string): Promise<CreditPosition | null> {
    const database = await this.open();
    const row = database.prepare("SELECT json FROM positions WHERE id = ?").get(positionId) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as CreditPosition) : null;
  }

  async getPositionByVault(vaultRef: string): Promise<CreditPosition | null> {
    const database = await this.open();
    const canonical = canonicalVaultRef(vaultRef);
    const rows = database.prepare("SELECT json FROM positions").all() as Array<{ json: string }>;
    for (const row of rows) {
      const position = JSON.parse(row.json) as CreditPosition;
      if (canonicalVaultRef(position.vaultRef) === canonical) return position;
    }
    return null;
  }

  async listPositions(page?: PageOptions): Promise<CreditPosition[]> {
    const database = await this.open();
    if (!page) {
      const rows = database.prepare("SELECT json FROM positions ORDER BY id").all() as Array<{ json: string }>;
      return rows.map((row) => JSON.parse(row.json) as CreditPosition);
    }
    const { limit, offset } = normalizePage(page);
    const rows = database
      .prepare("SELECT json FROM positions ORDER BY id LIMIT ? OFFSET ?")
      .all(limit, offset) as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(row.json) as CreditPosition);
  }

  async countPositions(): Promise<number> {
    const database = await this.open();
    return (database.prepare("SELECT COUNT(*) AS n FROM positions").get() as { n: number }).n;
  }

  async savePosition(position: CreditPosition): Promise<CreditPosition> {
    const database = await this.open();
    const canonical = { ...position, vaultRef: canonicalVaultRef(position.vaultRef) };
    const exists = database.prepare("SELECT id FROM positions WHERE id = ?").get(canonical.id);
    if (!exists) {
      const count = (database.prepare("SELECT COUNT(*) AS n FROM positions").get() as { n: number }).n;
      if (count >= MAX_POSITIONS) throw new PositionCapacityError();
    }
    database.prepare("INSERT OR REPLACE INTO positions (id, json) VALUES (?, ?)").run(canonical.id, JSON.stringify(canonical));
    return structuredClone(canonical);
  }

  async deletePositionCascade(positionId: string): Promise<void> {
    const database = await this.open();
    this.transaction(database, () => {
      database.prepare("DELETE FROM positions WHERE id = ?").run(positionId);
      database.prepare("DELETE FROM receipts WHERE position_id = ?").run(positionId);
      const draws = database.prepare("SELECT fingerprint FROM processed_draws").all() as Array<{ fingerprint: string }>;
      const removeDraw = database.prepare("DELETE FROM processed_draws WHERE fingerprint = ?");
      for (const row of draws) {
        if (row.fingerprint.startsWith(`${positionId}:`)) removeDraw.run(row.fingerprint);
      }
      database.prepare("DELETE FROM transition_journal WHERE position_id = ?").run(positionId);
      const seen = database.prepare("SELECT fingerprint, json FROM seen_txs").all() as Array<{ fingerprint: string; json: string }>;
      const removeSeen = database.prepare("DELETE FROM seen_txs WHERE fingerprint = ?");
      for (const row of seen) {
        if ((JSON.parse(row.json) as SeenTxRecord).positionId === positionId) removeSeen.run(row.fingerprint);
      }
    });
  }

  async renamePosition(oldId: string, position: CreditPosition): Promise<void> {
    const database = await this.open();
    this.transaction(database, () => {
      database.prepare("DELETE FROM positions WHERE id = ?").run(oldId);
      database.prepare("INSERT OR REPLACE INTO positions (id, json) VALUES (?, ?)").run(position.id, JSON.stringify(position));
      const receipts = database.prepare("SELECT id, json FROM receipts WHERE position_id = ?").all(oldId) as Array<{ id: string; json: string }>;
      const putReceipt = database.prepare("UPDATE receipts SET position_id = ?, json = ? WHERE id = ?");
      for (const row of receipts) {
        const receipt = JSON.parse(row.json) as DecisionReceipt;
        receipt.positionId = position.id;
        putReceipt.run(position.id, JSON.stringify(receipt), row.id);
      }
      const draws = database.prepare("SELECT fingerprint, json FROM processed_draws").all() as Array<{ fingerprint: string; json: string }>;
      const removeDraw = database.prepare("DELETE FROM processed_draws WHERE fingerprint = ?");
      const putDraw = database.prepare("INSERT OR REPLACE INTO processed_draws (fingerprint, json) VALUES (?, ?)");
      for (const row of draws) {
        if (!row.fingerprint.startsWith(`${oldId}:`)) continue;
        const receipt = JSON.parse(row.json) as DecisionReceipt;
        receipt.positionId = position.id;
        removeDraw.run(row.fingerprint);
        putDraw.run(`${position.id}:${row.fingerprint.slice(oldId.length + 1)}`, JSON.stringify(receipt));
      }
      const seen = database.prepare("SELECT fingerprint, json FROM seen_txs").all() as Array<{ fingerprint: string; json: string }>;
      const putSeen = database.prepare("UPDATE seen_txs SET json = ? WHERE fingerprint = ?");
      for (const row of seen) {
        const record = JSON.parse(row.json) as SeenTxRecord;
        if (record.positionId === oldId) {
          record.positionId = position.id;
          putSeen.run(JSON.stringify(record), row.fingerprint);
        }
      }
      const journal = database.prepare("SELECT id, json FROM transition_journal WHERE position_id = ?").all(oldId) as Array<{ id: string; json: string }>;
      const putJournal = database.prepare("UPDATE transition_journal SET position_id = ?, json = ? WHERE id = ?");
      for (const row of journal) {
        const entry = JSON.parse(row.json) as TransitionJournalEntry;
        entry.positionId = position.id;
        putJournal.run(position.id, JSON.stringify(entry), row.id);
      }
    });
  }

  // --- Receipts ---

  async getReceipts(positionId?: string, page?: PageOptions): Promise<DecisionReceipt[]> {
    const database = await this.open();
    const { limit, offset } = page ? normalizePage(page) : { limit: -1, offset: 0 };
    const rows = positionId
      ? (database.prepare("SELECT json FROM receipts WHERE position_id = ? ORDER BY seq DESC LIMIT ? OFFSET ?").all(positionId, limit, offset) as Array<{ json: string }>)
      : (database.prepare("SELECT json FROM receipts ORDER BY seq DESC LIMIT ? OFFSET ?").all(limit, offset) as Array<{ json: string }>);
    return rows.map((row) => JSON.parse(row.json) as DecisionReceipt);
  }

  async countReceipts(positionId?: string): Promise<number> {
    const database = await this.open();
    const row = positionId
      ? (database.prepare("SELECT COUNT(*) AS n FROM receipts WHERE position_id = ?").get(positionId) as { n: number })
      : (database.prepare("SELECT COUNT(*) AS n FROM receipts").get() as { n: number });
    return row.n;
  }

  async addReceipt(receipt: DecisionReceipt): Promise<void> {
    const database = await this.open();
    this.transaction(database, () => {
      database.prepare("INSERT INTO receipts (id, position_id, json) VALUES (?, ?, ?)").run(receipt.id, receipt.positionId, JSON.stringify(receipt));
      this.pruneReceipts(database, receipt.id);
    });
  }

  /**
   * Write the position, its receipt, and the journal cleanup in ONE
   * transaction, so recovery never sees a committed transition as unresolved.
   */
  async commitTransition(position: CreditPosition, receipt: DecisionReceipt, journalId?: string): Promise<void> {
    const database = await this.open();
    this.transaction(database, () => {
      database.prepare("INSERT OR REPLACE INTO positions (id, json) VALUES (?, ?)").run(position.id, JSON.stringify(position));
      database.prepare("INSERT INTO receipts (id, position_id, json) VALUES (?, ?, ?)").run(receipt.id, receipt.positionId, JSON.stringify(receipt));
      this.pruneReceipts(database, receipt.id);
      if (journalId) database.prepare("DELETE FROM transition_journal WHERE id = ?").run(journalId);
    });
  }

  // --- Idempotency / Processed Draws ---

  async getProcessedDraw(fingerprint: string): Promise<DecisionReceipt | undefined> {
    const database = await this.open();
    const row = database.prepare("SELECT json FROM processed_draws WHERE fingerprint = ?").get(fingerprint) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as DecisionReceipt) : undefined;
  }

  async getAllProcessedDraws(): Promise<Record<string, DecisionReceipt>> {
    const database = await this.open();
    const rows = database.prepare("SELECT fingerprint, json FROM processed_draws").all() as Array<{ fingerprint: string; json: string }>;
    const out: Record<string, DecisionReceipt> = {};
    for (const row of rows) out[row.fingerprint] = JSON.parse(row.json) as DecisionReceipt;
    return out;
  }

  async rememberProcessedDraw(fingerprint: string, receipt: DecisionReceipt): Promise<void> {
    const database = await this.open();
    this.transaction(database, () => {
      database.prepare("INSERT OR REPLACE INTO processed_draws (fingerprint, json) VALUES (?, ?)").run(fingerprint, JSON.stringify(receipt));
      this.pruneTable(database, "processed_draws", "fingerprint", MAX_PROCESSED_DRAWS, (r: DecisionReceipt) => r.createdAt, fingerprint);
    });
  }

  async forgetProcessedDraw(fingerprint: string): Promise<void> {
    const database = await this.open();
    database.prepare("DELETE FROM processed_draws WHERE fingerprint = ?").run(fingerprint);
  }

  // --- Proofs ---

  async saveProof(proof: LoanHealthProof): Promise<void> {
    const database = await this.open();
    this.transaction(database, () => {
      database.prepare("INSERT OR REPLACE INTO proofs (digest, json) VALUES (?, ?)").run(proof.digest, JSON.stringify(proof));
      this.pruneTable(database, "proofs", "digest", MAX_PROOFS, (p: LoanHealthProof) => p.observedAt, proof.digest);
    });
  }

  // --- Seen transactions and write-ahead journal ---

  async getSeenTx(fingerprint: string): Promise<SeenTxRecord | undefined> {
    const database = await this.open();
    const row = database.prepare("SELECT json FROM seen_txs WHERE fingerprint = ?").get(fingerprint) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as SeenTxRecord) : undefined;
  }

  async rememberSeenTx(record: SeenTxRecord): Promise<void> {
    const database = await this.open();
    this.transaction(database, () => {
      database.prepare("INSERT OR REPLACE INTO seen_txs (fingerprint, json) VALUES (?, ?)").run(record.fingerprint, JSON.stringify(record));
      this.pruneTable(database, "seen_txs", "fingerprint", MAX_SEEN_TXS, (r: SeenTxRecord) => r.createdAt, record.fingerprint);
    });
  }

  async claimSeenTx(record: SeenTxRecord): Promise<SeenTxRecord | null> {
    const database = await this.open();
    return this.transaction(database, () => {
      const inserted = database
        .prepare("INSERT INTO seen_txs (fingerprint, json) VALUES (?, ?) ON CONFLICT(fingerprint) DO NOTHING")
        .run(record.fingerprint, JSON.stringify(record));
      if (Number(inserted.changes) > 0) {
        this.pruneTable(database, "seen_txs", "fingerprint", MAX_SEEN_TXS, (r: SeenTxRecord) => r.createdAt, record.fingerprint);
        return null;
      }
      const row = database.prepare("SELECT json FROM seen_txs WHERE fingerprint = ?").get(record.fingerprint) as { json: string };
      return JSON.parse(row.json) as SeenTxRecord;
    });
  }

  async prepareJournal(entry: TransitionJournalEntry): Promise<TransitionJournalEntry | null> {
    const database = await this.open();
    return this.transaction(database, () => {
      const existingRow = database.prepare("SELECT json FROM transition_journal WHERE id = ?").get(entry.id) as
        | { json: string }
        | undefined;
      if (!existingRow) {
        const count = (database.prepare("SELECT COUNT(*) AS n FROM transition_journal").get() as { n: number }).n;
        if (count >= MAX_JOURNAL_ENTRIES) {
          throw new Error(
            `Transition journal capacity reached (${MAX_JOURNAL_ENTRIES}); refusing to journal a new broadcast until an operator resolves pending entries`,
          );
        }
      }
      const inserted = database
        .prepare("INSERT INTO transition_journal (id, position_id, json) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING")
        .run(entry.id, entry.positionId, JSON.stringify(entry));
      if (Number(inserted.changes) > 0) return null;
      const row = database.prepare("SELECT json FROM transition_journal WHERE id = ?").get(entry.id) as { json: string };
      return JSON.parse(row.json) as TransitionJournalEntry;
    });
  }

  async updateJournal(entry: TransitionJournalEntry): Promise<void> {
    const database = await this.open();
    database
      .prepare("INSERT OR REPLACE INTO transition_journal (id, position_id, json) VALUES (?, ?, ?)")
      .run(entry.id, entry.positionId, JSON.stringify(entry));
  }

  async deleteJournal(id: string): Promise<void> {
    const database = await this.open();
    database.prepare("DELETE FROM transition_journal WHERE id = ?").run(id);
  }

  async listJournals(page?: PageOptions): Promise<TransitionJournalEntry[]> {
    const database = await this.open();
    const { limit, offset } = page ? normalizePage(page) : { limit: -1, offset: 0 };
    const rows = database
      .prepare("SELECT json FROM transition_journal ORDER BY id LIMIT ? OFFSET ?")
      .all(limit, offset) as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(row.json) as TransitionJournalEntry);
  }

  async countJournals(): Promise<number> {
    const database = await this.open();
    return (database.prepare("SELECT COUNT(*) AS n FROM transition_journal").get() as { n: number }).n;
  }

  async getPendingReceipts(page?: PageOptions): Promise<DecisionReceipt[]> {
    const database = await this.open();
    const { limit, offset } = page ? normalizePage(page) : { limit: -1, offset: 0 };
    const rows = database
      .prepare(
        `SELECT json FROM receipts
         WHERE json LIKE '%:pending:%' OR json LIKE '%:reconcile:%'
         ORDER BY seq DESC LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(row.json) as DecisionReceipt);
  }

  async countPendingReceipts(): Promise<number> {
    const database = await this.open();
    const row = database
      .prepare(
        "SELECT COUNT(*) AS n FROM receipts WHERE json LIKE '%:pending:%' OR json LIKE '%:reconcile:%'",
      )
      .get() as { n: number };
    return row.n;
  }

  async listFrozenPositions(page?: PageOptions): Promise<CreditPosition[]> {
    const database = await this.open();
    const { limit, offset } = page ? normalizePage(page) : { limit: -1, offset: 0 };
    const rows = database
      .prepare("SELECT json FROM positions WHERE json LIKE '%\"state\":\"FROZEN\"%' ORDER BY id LIMIT ? OFFSET ?")
      .all(limit, offset) as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(row.json) as CreditPosition);
  }

  async countFrozenPositions(): Promise<number> {
    const database = await this.open();
    const row = database
      .prepare("SELECT COUNT(*) AS n FROM positions WHERE json LIKE '%\"state\":\"FROZEN\"%'" )
      .get() as { n: number };
    return row.n;
  }

  async pruneDemoPositions(keep = MAX_DEMO_POSITIONS): Promise<string[]> {
    const database = await this.open();
    const rows = database.prepare("SELECT id, json FROM positions ORDER BY rowid").all() as Array<{ id: string; json: string }>;
    const demoIds = rows
      .map((row) => JSON.parse(row.json) as CreditPosition)
      .filter((p) => (p.demo || isDemoVault(p.vaultRef)) && p.id !== "pos_demo_01")
      .map((p) => p.id);
    if (demoIds.length <= keep) return [];
    const doomed = demoIds.slice(0, demoIds.length - keep);
    for (const id of doomed) await this.deletePositionCascade(id);
    return doomed;
  }

  // --- Reset / maintenance ---

  async reset(): Promise<void> {
    const database = await this.open();
    this.transaction(database, () => {
      database.exec("DELETE FROM positions");
      database.exec("DELETE FROM receipts");
      database.exec("DELETE FROM processed_draws");
      database.exec("DELETE FROM proofs");
      database.exec("DELETE FROM seen_txs");
      database.exec("DELETE FROM transition_journal");
    });
    await this.seedIfEmpty(database);
  }

  async flush(): Promise<void> {
    // DatabaseSync writes synchronously; nothing to await.
  }

  writeError(): unknown {
    return null;
  }
}
