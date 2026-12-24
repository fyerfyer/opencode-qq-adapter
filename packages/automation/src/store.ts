import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { filterDuplicateEntries } from "./normalize.js";

export interface JobState {
  jobId: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastError: string | null;
  failureCount: number;
  etag: string | null;
  lastModified: string | null;
  initialized: boolean;
  updatedAt: number;
}

export type JobStatePatch = Partial<Omit<JobState, "jobId">>;

export interface SeenItemInput {
  externalId: string;
  urlHash?: string | null;
}

interface JobRow {
  jobId: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastError: string | null;
  failureCount: number;
  etag: string | null;
  lastModified: string | null;
  initialized: number;
  updatedAt: number;
}

const JOB_COLUMNS = `
  job_id AS jobId,
  next_run_at AS nextRunAt,
  last_run_at AS lastRunAt,
  last_status AS lastStatus,
  last_error AS lastError,
  failure_count AS failureCount,
  etag AS etag,
  last_modified AS lastModified,
  initialized AS initialized,
  updated_at AS updatedAt
`;

function defaultState(jobId: string, now: number, nextRunAt: number | null): JobState {
  return {
    jobId,
    nextRunAt,
    lastRunAt: null,
    lastStatus: null,
    lastError: null,
    failureCount: 0,
    etag: null,
    lastModified: null,
    initialized: false,
    updatedAt: now,
  };
}

function toJobState(row: JobRow): JobState {
  return {
    jobId: row.jobId,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    lastStatus: row.lastStatus,
    lastError: row.lastError,
    failureCount: row.failureCount,
    etag: row.etag,
    lastModified: row.lastModified,
    initialized: row.initialized !== 0,
    updatedAt: row.updatedAt,
  };
}

/** SQLite persistence for automation job state, cursors and seen items. */
export class AutomationStore {
  readonly databasePath: string;
  readonly #db: Database.Database;
  #closed = false;

  constructor(path = ":memory:") {
    this.databasePath = path;
    if (path !== ":memory:" && !path.startsWith("file:")) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.#db = new Database(path);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("busy_timeout = 5000");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_status TEXT,
        last_error TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0,
        etag TEXT,
        last_modified TEXT,
        initialized INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seen_items (
        source_id TEXT NOT NULL,
        external_id TEXT NOT NULL,
        url_hash TEXT,
        first_seen_at INTEGER NOT NULL,
        PRIMARY KEY (source_id, external_id)
      );
      CREATE INDEX IF NOT EXISTS idx_seen_items_source_url_hash
        ON seen_items (source_id, url_hash);
    `);
  }

  /** Create a row if missing without resetting existing scheduling/cursor state. */
  upsertJob(jobId: string, now: number, nextRunAt: number | null = null): JobState {
    this.#db
      .prepare(
        `INSERT INTO jobs (job_id, next_run_at, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(job_id) DO NOTHING`,
      )
      .run(jobId, nextRunAt, now);
    const state = this.loadJob(jobId);
    if (state === null) throw new Error(`automation job '${jobId}' was not persisted`);
    return state;
  }

  loadJob(jobId: string): JobState | null {
    const row = this.#db.prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE job_id = ?`).get(jobId) as
      | JobRow
      | undefined;
    return row === undefined ? null : toJobState(row);
  }

  listJobs(): JobState[] {
    const rows = this.#db
      .prepare(`SELECT ${JOB_COLUMNS} FROM jobs ORDER BY job_id ASC`)
      .all() as JobRow[];
    return rows.map(toJobState);
  }

  saveJob(state: JobState): void {
    this.#db
      .prepare(
        `INSERT INTO jobs (
           job_id, next_run_at, last_run_at, last_status, last_error,
           failure_count, etag, last_modified, initialized, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           next_run_at = excluded.next_run_at,
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           last_error = excluded.last_error,
           failure_count = excluded.failure_count,
           etag = excluded.etag,
           last_modified = excluded.last_modified,
           initialized = excluded.initialized,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.jobId,
        state.nextRunAt,
        state.lastRunAt,
        state.lastStatus,
        state.lastError,
        state.failureCount,
        state.etag,
        state.lastModified,
        state.initialized ? 1 : 0,
        state.updatedAt,
      );
  }

  updateJob(jobId: string, patch: JobStatePatch, now = Date.now()): JobState {
    const existing = this.loadJob(jobId) ?? defaultState(jobId, now, null);
    const next: JobState = {
      ...existing,
      ...patch,
      jobId,
      updatedAt: patch.updatedAt ?? now,
    };
    this.saveJob(next);
    return next;
  }

  hasSeen(sourceId: string, externalId: string): boolean {
    const row = this.#db
      .prepare("SELECT 1 AS present FROM seen_items WHERE source_id = ? AND external_id = ?")
      .get(sourceId, externalId) as { present: number } | undefined;
    return row !== undefined;
  }

  hasSeenUrlHash(sourceId: string, urlHash: string): boolean {
    if (urlHash.length === 0) return false;
    const row = this.#db
      .prepare("SELECT 1 AS present FROM seen_items WHERE source_id = ? AND url_hash = ? LIMIT 1")
      .get(sourceId, urlHash) as { present: number } | undefined;
    return row !== undefined;
  }

  markSeen(
    sourceId: string,
    externalId: string,
    urlHash: string | null = null,
    now = Date.now(),
  ): void {
    this.#db
      .prepare(
        `INSERT INTO seen_items (source_id, external_id, url_hash, first_seen_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_id, external_id) DO UPDATE SET
           url_hash = COALESCE(excluded.url_hash, seen_items.url_hash)`,
      )
      .run(sourceId, externalId, urlHash, now);
  }

  /** Insert many seen rows in one transaction. */
  markMany(sourceId: string, items: SeenItemInput[], now = Date.now()): number {
    const statement = this.#db.prepare(
      `INSERT INTO seen_items (source_id, external_id, url_hash, first_seen_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(source_id, external_id) DO UPDATE SET
         url_hash = COALESCE(excluded.url_hash, seen_items.url_hash)`,
    );
    const run = this.#db.transaction((entries: SeenItemInput[]) => {
      let changes = 0;
      for (const item of entries) {
        statement.run(sourceId, item.externalId, item.urlHash ?? null, now);
        changes += 1;
      }
      return changes;
    });
    return run(items);
  }

  /** Filter out rows already seen by external id or canonical URL hash (and in-batch duplicates). */
  filterUnseen<T extends SeenItemInput>(sourceId: string, items: T[]): T[] {
    return filterDuplicateEntries(
      items,
      (item) => ({ key: item.externalId, urlHash: item.urlHash ?? null }),
      (identity) =>
        this.hasSeen(sourceId, identity.key) ||
        (identity.urlHash !== null && this.hasSeenUrlHash(sourceId, identity.urlHash)),
    );
  }

  transaction<T>(task: () => T): T {
    const run = this.#db.transaction(task);
    return run();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
