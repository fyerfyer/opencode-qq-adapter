import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { ApprovalRecord } from "../../src/domain/approval.js";
import {
  applyMigrations,
  loadMigrations,
  MIGRATIONS,
  type Migration,
} from "../../src/store/migrations.js";
import { SqliteStore } from "../../src/store/sqlite.js";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "01TESTAPPROVAL000000000000",
    shortId: "ABCD1234",
    runId: "run-1",
    chatKey: "private:20000",
    actorQq: 20000,
    projectId: "demo",
    sessionId: "ses_1",
    permissionId: "per_1",
    action: "shell",
    resources: ["git push origin main"],
    message: "run a command",
    status: "pending",
    requestedAt: 1000,
    expiresAt: 2000,
    repliedAt: null,
    repliedBy: null,
    decision: null,
    qqMessageId: "9001",
    ...overrides,
  };
}

describe("SqliteStore M2 repositories", () => {
  it("stores conversation actor and finds conversations by session", () => {
    const store = new SqliteStore(":memory:");
    expect(store.conversations.count()).toBe(0);
    store.conversations.upsert({
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: "ses_1",
      actorQq: 20000,
      agent: null,
      createdAt: 1,
      lastActiveAt: 2,
    });
    expect(store.conversations.count()).toBe(1);
    expect(store.conversations.findBySession("ses_1")?.actorQq).toBe(20000);
    expect(store.conversations.get("private:20000")?.actorQq).toBe(20000);
    store.conversations.setSession("private:20000", null, "review");
    expect(store.conversations.get("private:20000")).toMatchObject({
      sessionId: null,
      agent: "review",
    });
    store.close();
  });

  it("clears queued run payloads when a run finishes", () => {
    const store = new SqliteStore(":memory:");
    store.runs.enqueue(
      {
        id: "run_payload",
        chatKey: "private:20000",
        projectId: "demo",
        sessionId: null,
        actorQq: 20000,
        status: "queued",
        startedAt: 100,
        finishedAt: null,
        stopReason: null,
        error: null,
        usageJson: null,
      },
      '{"message":{"text":"secret"}}',
    );
    expect(store.runs.getPayload("run_payload")).toContain("secret");
    store.runs.finish("run_payload", { status: "completed", finishedAt: 200 });
    expect(store.runs.getPayload("run_payload")).toBeNull();
    expect(store.runs.get("run_payload")).toMatchObject({
      status: "completed",
      finishedAt: 200,
    });
    store.close();
  });

  it("prunes only terminal runs older than the cutoff", () => {
    const store = new SqliteStore(":memory:");
    const base = {
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: null,
      actorQq: 20000,
      startedAt: 10,
      stopReason: null,
      error: null,
      usageJson: null,
    };
    store.runs.create({
      ...base,
      id: "run_completed_old",
      status: "completed",
      finishedAt: 20,
    });
    store.runs.create({
      ...base,
      id: "run_failed_old",
      status: "failed",
      finishedAt: 15,
    });
    store.runs.create({
      ...base,
      id: "run_interrupted_old",
      status: "interrupted",
      finishedAt: null,
    });
    store.runs.create({
      ...base,
      id: "run_rejected_old",
      status: "rejected",
      finishedAt: 10,
    });
    store.runs.create({
      ...base,
      id: "run_running_old",
      status: "running",
      finishedAt: null,
    });
    store.runs.create({
      ...base,
      id: "run_completed_recent",
      status: "completed",
      startedAt: 200,
      finishedAt: 210,
    });

    expect(store.runs.prune(100)).toBe(4);
    expect(store.runs.get("run_completed_old")).toBeNull();
    expect(store.runs.get("run_failed_old")).toBeNull();
    expect(store.runs.get("run_interrupted_old")).toBeNull();
    expect(store.runs.get("run_rejected_old")).toBeNull();
    expect(store.runs.get("run_running_old")?.status).toBe("running");
    expect(store.runs.get("run_completed_recent")?.status).toBe("completed");
    store.close();
  });

  it("prunes only non-pending approvals older than the cutoff", () => {
    const store = new SqliteStore(":memory:");
    store.approvals.create(
      approval({ id: "appr_pending_old", shortId: "PEND0001", permissionId: "per_1" }),
    );
    store.approvals.create(
      approval({
        id: "appr_approved_old",
        shortId: "APPR0001",
        permissionId: "per_2",
        status: "approved",
        requestedAt: 100,
        repliedAt: 110,
        repliedBy: 20000,
        decision: "once",
      }),
    );
    store.approvals.create(
      approval({
        id: "appr_rejected_old",
        shortId: "REJS0001",
        permissionId: "per_3",
        status: "rejected",
        requestedAt: 50,
        repliedAt: 60,
        repliedBy: 20000,
        decision: "reject",
      }),
    );
    store.approvals.create(
      approval({
        id: "appr_approved_recent",
        shortId: "APPR0002",
        permissionId: "per_4",
        status: "approved",
        requestedAt: 2000,
        repliedAt: 2010,
        repliedBy: 20000,
        decision: "once",
      }),
    );

    expect(store.approvals.prune(1000)).toBe(2);
    expect(store.approvals.get("appr_pending_old")?.status).toBe("pending");
    expect(store.approvals.get("appr_approved_old")).toBeNull();
    expect(store.approvals.get("appr_rejected_old")).toBeNull();
    expect(store.approvals.get("appr_approved_recent")?.status).toBe("approved");
    store.close();
  });

  it("persists approvals and resolves pending items by session or QQ message", () => {
    const store = new SqliteStore(":memory:");
    store.approvals.create(approval());
    expect(store.approvals.getByPermission("ses_1", "per_1")?.shortId).toBe("ABCD1234");
    expect(store.approvals.findPendingByChat("private:20000")).toHaveLength(1);
    expect(store.approvals.findPendingBySession("ses_1")).toHaveLength(1);
    expect(store.approvals.findPendingByMessage("private:20000", "9001")?.id).toBe(
      "01TESTAPPROVAL000000000000",
    );

    store.approvals.update("01TESTAPPROVAL000000000000", {
      status: "approved",
      repliedAt: 1500,
      repliedBy: 20000,
      decision: "once",
    });
    const record = store.approvals.get("01TESTAPPROVAL000000000000");
    expect(record).toMatchObject({ status: "approved", decision: "once", repliedBy: 20000 });
    expect(store.approvals.findPendingByChat("private:20000")).toHaveLength(0);
    store.close();
  });

  it("records audit events without requiring prompt content", () => {
    const store = new SqliteStore(":memory:");
    store.audit.record({
      ts: 100,
      actorQq: 20000,
      chatKey: "private:20000",
      projectId: "demo",
      action: "prompt.rejected",
      detail: { reason: "rate_limited" },
    });
    const events = store.audit.listRecent(10);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorQq: 20000,
      action: "prompt.rejected",
      detail: { reason: "rate_limited" },
    });
    store.close();
  });

  it("tracks daily usage and rate events", () => {
    const store = new SqliteStore(":memory:");
    store.usage.recordPrompt("2026-10-21", 20000, "demo");
    store.usage.addRunUsage("2026-10-21", 20000, "demo", {
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.002,
    });
    store.usage.recordEvent(1000, 20000, "demo", "prompt");
    store.usage.recordEvent(2000, 20000, "demo", "prompt");

    const daily = store.usage.getDaily("2026-10-21", 20000, "demo");
    expect(daily).toMatchObject({
      prompts: 1,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.002,
    });
    expect(store.usage.countEvents(20000, "prompt", 0)).toBe(2);
    expect(store.usage.pruneEvents(1500)).toBe(1);
    store.close();
  });

  it("fails fast when the database has migrations newer than this build", () => {
    const db = new Database(":memory:");
    applyMigrations(db, MIGRATIONS);
    db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
      MIGRATIONS.length + 1,
      1,
    );
    expect(() => applyMigrations(db, MIGRATIONS)).toThrow(
      new RegExp(`高于当前程序支持的最大版本 ${MIGRATIONS.length}`),
    );
    db.close();
  });

  it("fails fast when the database has an unknown migration version", () => {
    const db = new Database(":memory:");
    db.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
    );
    db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(0, 1);
    expect(() => applyMigrations(db, MIGRATIONS)).toThrow(/未知迁移版本 0/);
    db.close();
  });

  it("rolls back DDL and schema_migrations record when a migration fails", () => {
    const db = new Database(":memory:");
    const fakeMigrations: Migration[] = [
      { version: 1, sql: "CREATE TABLE good_table (id INTEGER PRIMARY KEY);" },
      {
        version: 2,
        sql: `
          CREATE TABLE half_table (id INTEGER PRIMARY KEY);
          ALTER TABLE missing_table ADD COLUMN nope TEXT;
        `,
      },
    ];

    expect(() => applyMigrations(db, fakeMigrations)).toThrow();
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(tables).toContain("good_table");
    expect(tables).not.toContain("half_table");
    const applied = db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number }>;
    expect(applied.map((row) => row.version)).toEqual([1]);
    db.close();
  });

  it("migrates legacy databases by dropping workspaces and adding queue columns", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-store-migrate-"));
    const path = join(root, "legacy.db");
    const raw = new Database(path);
    raw.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
    );
    for (const migration of MIGRATIONS.filter((item) => item.version <= 4)) {
      raw.exec(migration.sql);
      raw.exec(`INSERT INTO schema_migrations VALUES (${migration.version}, 1)`);
    }
    raw.exec(`
      INSERT INTO conversations
        (chat_key, project_id, workspace_id, session_id, actor_qq, agent, model, created_at, last_active_at)
      VALUES ('private:1', 'demo', 'shared:demo', 'ses_old', 1, NULL, NULL, 1, 1);
      INSERT INTO runs
        (id, chat_key, project_id, workspace_id, session_id, actor_qq, status, started_at, finished_at, stop_reason, error, usage_json)
      VALUES ('run_old', 'private:1', 'demo', 'shared:demo', 'ses_old', 1, 'completed', 1, 2, NULL, NULL, NULL);
      INSERT INTO audit_log
        (ts, actor_qq, chat_key, project_id, workspace_id, action, detail_json)
      VALUES (1, 1, 'private:1', 'demo', 'shared:demo', 'legacy.event', '{}');
    `);
    raw.close();

    const store = new SqliteStore(path);
    expect(store.conversations.get("private:1")).toMatchObject({
      sessionId: "ses_old",
      actorQq: 1,
    });
    expect(store.runs.get("run_old")?.status).toBe("completed");
    expect(store.audit.listRecent(10)[0]?.action).toBe("legacy.event");
    store.close();

    const check = new Database(path);
    const tables = check
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    expect(tables.map((table) => table.name)).not.toContain("workspaces");
    const runColumns = check.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
    const names = runColumns.map((column) => column.name);
    expect(names).toEqual(
      expect.arrayContaining(["queue_seq", "payload_json", "prompt_receipt_json"]),
    );
    expect(names).not.toContain("workspace_id");
    const conversationColumns = check.prepare("PRAGMA table_info(conversations)").all() as Array<{
      name: string;
    }>;
    expect(conversationColumns.map((column) => column.name)).not.toContain("model");
    check.close();
  });
});

describe("store SQL migrations loader", () => {
  it("loads six SQL migrations with continuous ascending versions", () => {
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const migration of MIGRATIONS) {
      expect(migration.sql.trim().length).toBeGreaterThan(0);
    }
    expect(MIGRATIONS[0]?.sql).toContain("CREATE TABLE IF NOT EXISTS conversations");
    expect(MIGRATIONS[4]?.sql).toContain("DROP TABLE IF EXISTS workspaces");
    expect(MIGRATIONS[5]?.sql).toContain("DROP COLUMN model");
  });

  it("loads valid migrations from a directory in version order", async () => {
    await withTempDir("qq-migrations-load-", async (root) => {
      await writeFile(join(root, "0002_second.sql"), "SELECT 2;");
      await writeFile(join(root, "0001_first.sql"), "SELECT 1;");
      expect(loadMigrations(root)).toEqual([
        { version: 1, sql: "SELECT 1;" },
        { version: 2, sql: "SELECT 2;" },
      ]);
    });
  });

  it("fails fast on missing or empty migration directories", async () => {
    await withTempDir("qq-migrations-missing-", async (root) => {
      expect(() => loadMigrations(join(root, "missing"))).toThrow(/迁移目录不存在.*pnpm build/);
      const emptyDir = join(root, "empty");
      await mkdir(emptyDir);
      expect(() => loadMigrations(emptyDir)).toThrow(/迁移目录为空/);
    });
  });

  it("fails fast on invalid filenames, duplicate versions and version gaps", async () => {
    await withTempDir("qq-migrations-invalid-", async (root) => {
      const badNameDir = join(root, "bad-name");
      await mkdir(badNameDir);
      await writeFile(join(badNameDir, "001_initial.sql"), "SELECT 1;");
      expect(() => loadMigrations(badNameDir)).toThrow(/非法迁移文件名/);

      const duplicateDir = join(root, "duplicate");
      await mkdir(duplicateDir);
      await writeFile(join(duplicateDir, "0001_first.sql"), "SELECT 1;");
      await writeFile(join(duplicateDir, "0001_second.sql"), "SELECT 2;");
      expect(() => loadMigrations(duplicateDir)).toThrow(/重复的迁移版本 1/);

      const gapDir = join(root, "gap");
      await mkdir(gapDir);
      await writeFile(join(gapDir, "0001_first.sql"), "SELECT 1;");
      await writeFile(join(gapDir, "0003_third.sql"), "SELECT 3;");
      expect(() => loadMigrations(gapDir)).toThrow(/连续递增/);
    });
  });
});
