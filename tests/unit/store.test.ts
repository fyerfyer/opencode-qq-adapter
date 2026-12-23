import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { ApprovalRecord } from "../../src/domain/approval.js";
import { MIGRATIONS } from "../../src/store/migrations.js";
import { SqliteStore } from "../../src/store/sqlite.js";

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
    store.conversations.upsert({
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: "ses_1",
      actorQq: 20000,
      agent: null,
      model: null,
      createdAt: 1,
      lastActiveAt: 2,
    });
    expect(store.conversations.findBySession("ses_1")?.actorQq).toBe(20000);
    expect(store.conversations.get("private:20000")?.actorQq).toBe(20000);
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
    check.close();
  });
});
