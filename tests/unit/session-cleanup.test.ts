import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationManager } from "../../src/conversation/manager.js";
import { bridgeSessionTitle } from "../../src/conversation/session-resolver.js";
import { AuditTrail } from "../../src/observability/audit.js";
import { buildLogger } from "../../src/observability/logger.js";
import { MessageSender } from "../../src/qq/sender.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import {
  FakeAgent,
  FakeOneBot,
  makeIncomingMessage,
  makeTestConfig,
  waitFor,
} from "../helpers/fakes.js";

const disposers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "qq-session-cleanup-"));
  const projectPath = join(root, "project");
  const config = makeTestConfig({ projectPath });
  const store = new SqliteStore(":memory:");
  const agent = new FakeAgent();
  const onebot = new FakeOneBot();
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const sender = new MessageSender(onebot, config.qq, logger);
  const audit = new AuditTrail(store, logger);
  const manager = new ConversationManager(config, store, agent, sender, logger, { audit });
  disposers.push(async () => {
    await manager.shutdown();
    store.close();
    logger.flush?.();
  });
  return { root, projectPath, config, store, agent, onebot, audit, manager };
}

async function createBridgeSession(
  manager: ConversationManager,
  onebot: FakeOneBot,
  chatKey = "private:20000",
): Promise<string> {
  await manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
  await waitFor(
    () => manager.getConversation(chatKey)?.sessionId !== null,
    3000,
    "session created",
  );
  await waitFor(() => onebot.texts().some((text) => text.includes("fake answer")), 3000, "answer");
  const sessionId = manager.getConversation(chatKey)?.sessionId;
  if (sessionId === null || sessionId === undefined) throw new Error("missing session");
  return sessionId;
}

describe("session cleanup", () => {
  it("deletes the bridge-owned session on !new/reset while preserving preferences", async () => {
    const { store, agent, onebot, manager } = await setup();
    const sessionId = await createBridgeSession(manager, onebot);
    expect(agent.sessions.get(sessionId)?.title).toContain("qq:private:20000");
    store.conversations.setSession("private:20000", sessionId, "review", "fake/model-b");

    const result = await manager.resetSession("private:20000");
    expect(result.ok).toBe(true);
    expect(agent.deletedSessions).toEqual([sessionId]);
    expect(agent.sessions.has(sessionId)).toBe(false);
    expect(store.conversations.get("private:20000")).toMatchObject({
      sessionId: null,
      agent: "review",
      model: "fake/model-b",
    });
  });

  it("deletes the old bridge session when switching targets", async () => {
    const { root, config, agent, onebot, manager } = await setup();
    const otherPath = join(root, "other");
    config.projects.other = {
      path: otherPath,
      agent: null,
      model: null,
      hidden: false,
    };
    const sessionId = await createBridgeSession(manager, onebot);
    const result = await manager.setProject("private:20000", "other", 20000);
    expect(result.ok).toBe(true);
    expect(agent.deletedSessions).toEqual([sessionId]);
    expect(manager.getConversation("private:20000")).toMatchObject({
      projectId: "other",
      sessionId: null,
    });
  });

  it("keeps TUI-created sessions untouched and only clears the local binding", async () => {
    const { store, agent, manager } = await setup();
    const tui = await agent.createSession({ directory: "/tmp", title: "tui session" });
    store.conversations.upsert({
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: tui.id,
      actorQq: 20000,
      agent: null,
      model: null,
      createdAt: 1,
      lastActiveAt: 1,
    });
    const result = await manager.resetSession("private:20000");
    expect(result.ok).toBe(true);
    expect(agent.deletedSessions).toEqual([]);
    expect(agent.sessions.has(tui.id)).toBe(true);
    expect(manager.getConversation("private:20000")?.sessionId).toBeNull();
  });

  it("keeps the local binding and audits when deletion fails", async () => {
    const { store, agent, onebot, audit, manager } = await setup();
    const sessionId = await createBridgeSession(manager, onebot);
    agent.deleteSession = async () => {
      throw new Error("delete boom");
    };
    const result = await manager.resetSession("private:20000");
    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toContain("删除旧 OpenCode 会话失败");
    expect(store.conversations.get("private:20000")?.sessionId).toBe(sessionId);
    expect(agent.sessions.has(sessionId)).toBe(true);
    expect(audit.listRecent(10).some((entry) => entry.action === "session.delete_failed")).toBe(
      true,
    );
  });

  it("sweeps unbound bridge sessions but leaves referenced and TUI sessions alone", async () => {
    const { store, agent, manager } = await setup();
    const orphan = await agent.createSession({
      directory: "/tmp",
      title: bridgeSessionTitle("private:999", "demo"),
    });
    const tui = await agent.createSession({ directory: "/tmp", title: "personal tui" });
    const bound = await agent.createSession({
      directory: "/tmp",
      title: bridgeSessionTitle("private:20000", "demo"),
    });
    store.conversations.upsert({
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: bound.id,
      actorQq: 20000,
      agent: null,
      model: null,
      createdAt: 1,
      lastActiveAt: 1,
    });

    expect(await manager.cleanupOrphanSessions()).toBe(1);
    expect(agent.deletedSessions).toEqual([orphan.id]);
    expect(agent.sessions.has(tui.id)).toBe(true);
    expect(agent.sessions.has(bound.id)).toBe(true);
  });
});
