import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationManager } from "../../src/conversation/manager.js";
import { SqliteRunQueue } from "../../src/conversation/run-queue.js";
import { bridgeSessionTitle } from "../../src/conversation/session-resolver.js";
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
  const root = await mkdtemp(join(tmpdir(), "qq-recovery-"));
  const dbPath = join(root, "state.db");
  const projectPath = join(root, "project");
  const config = makeTestConfig({ projectPath });
  const store = new SqliteStore(dbPath);
  const agent = new FakeAgent();
  const onebot = new FakeOneBot();
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const sender = new MessageSender(onebot, config.qq, logger);
  const manager = new ConversationManager(config, store, agent, sender, logger);
  disposers.push(async () => {
    await manager.shutdown();
    store.close();
    logger.flush?.();
  });
  return { root, config, store, agent, onebot, sender, manager };
}

describe("run recovery", () => {
  it("resumes queued runs from SQLite after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-recovery-queued-"));
    const dbPath = join(root, "state.db");
    const projectPath = join(root, "project");
    const config = makeTestConfig({ projectPath });
    const store = new SqliteStore(dbPath);
    const queue = new SqliteRunQueue(store);
    const runId = await queue.enqueue({
      chatKey: "private:20000",
      projectId: "demo",
      actorQq: 20000,
      message: makeIncomingMessage({ text: "queued prompt" }),
      rawText: "queued prompt",
      profile: null,
    });
    store.close();

    const reopened = new SqliteStore(dbPath);
    const agent = new FakeAgent();
    agent.answer = "queued answer";
    const onebot = new FakeOneBot();
    const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
    const sender = new MessageSender(onebot, config.qq, logger);
    const manager = new ConversationManager(config, reopened, agent, sender, logger);
    disposers.push(async () => {
      await manager.shutdown();
      reopened.close();
      logger.flush?.();
    });
    await manager.start();
    await waitFor(
      () => onebot.texts().some((text) => text.includes("queued answer")),
      3000,
      "queued answer",
    );
    expect(agent.prompts[0]?.text).toBe("queued prompt");
    expect(reopened.runs.get(runId)?.status).toBe("completed");
  });

  it("adopts a completed OpenCode result without replaying the prompt", async () => {
    const { config, store, agent, onebot, manager } = await setup();
    const chatKey = "private:20000";
    const session = await agent.createSession({
      directory: config.projects.demo?.path ?? "",
      title: bridgeSessionTitle(chatKey, "demo"),
      agent: "qq-code",
    });
    const now = Date.now();
    agent.messages.set(session.id, [
      {
        id: "assistant_1",
        type: "assistant",
        text: "adopted answer",
        created: now,
        error: null,
        cost: 0.01,
        agent: "qq-code",
        model: "fake/model-a",
        tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        id: "user_1",
        type: "user",
        text: "original prompt",
        created: now - 1,
        error: null,
        cost: null,
        agent: null,
        model: null,
        tokens: null,
      },
    ]);
    const stored = agent.sessions.get(session.id);
    if (stored !== undefined) stored.idle = now;
    store.conversations.upsert({
      chatKey,
      projectId: "demo",
      sessionId: session.id,
      actorQq: 20000,
      agent: "qq-code",
      createdAt: now - 2,
      lastActiveAt: now - 2,
    });
    const queue = new SqliteRunQueue(store);
    const runId = await queue.enqueue({
      chatKey,
      projectId: "demo",
      actorQq: 20000,
      message: makeIncomingMessage({ text: "original prompt" }),
      rawText: "original prompt",
      profile: null,
      now: now - 2,
    });
    store.runs.setSession(runId, session.id);
    store.runs.setPromptReceipt(runId, { messageId: "user_1", created: now - 1 });
    store.runs.setStatus(runId, "running");

    await manager.start();
    await waitFor(
      () => onebot.texts().some((text) => text.includes("adopted answer")),
      3000,
      "adopted answer",
    );
    expect(agent.prompts).toHaveLength(0);
    expect(store.runs.get(runId)?.status).toBe("completed");
  });

  it("marks runs with a missing session interrupted and notifies without replay", async () => {
    const { store, agent, onebot, manager } = await setup();
    const queue = new SqliteRunQueue(store);
    const runId = await queue.enqueue({
      chatKey: "private:20000",
      projectId: "demo",
      actorQq: 20000,
      message: makeIncomingMessage({ text: "lost prompt" }),
      rawText: "lost prompt",
      profile: null,
    });
    store.runs.setSession(runId, "ses_missing");
    store.runs.setStatus(runId, "running");

    await manager.start();
    await waitFor(
      () => onebot.texts().some((text) => text.includes("上次任务已中断")),
      3000,
      "interrupted notice",
    );
    expect(agent.prompts).toHaveLength(0);
    expect(store.runs.get(runId)).toMatchObject({
      status: "interrupted",
      stopReason: "bridge_restart_session_missing",
    });
  });

  it("re-attaches wait to a run still executing in OpenCode", async () => {
    const { config, store, agent, onebot, manager } = await setup();
    const chatKey = "private:20000";
    const session = await agent.createSession({
      directory: config.projects.demo?.path ?? "",
      title: bridgeSessionTitle(chatKey, "demo"),
      agent: "qq-code",
    });
    const now = Date.now();
    agent.messages.set(session.id, [
      {
        id: "user_live",
        type: "user",
        text: "live prompt",
        created: now,
        error: null,
        cost: null,
        agent: null,
        model: null,
        tokens: null,
      },
    ]);
    store.conversations.upsert({
      chatKey,
      projectId: "demo",
      sessionId: session.id,
      actorQq: 20000,
      agent: "qq-code",
      createdAt: now,
      lastActiveAt: now,
    });
    const queue = new SqliteRunQueue(store);
    const runId = await queue.enqueue({
      chatKey,
      projectId: "demo",
      actorQq: 20000,
      message: makeIncomingMessage({ text: "live prompt" }),
      rawText: "live prompt",
      profile: null,
      now,
    });
    store.runs.setSession(runId, session.id);
    store.runs.setPromptReceipt(runId, { messageId: "user_live", created: now });
    store.runs.setStatus(runId, "running");
    agent.answer = "resumed answer";
    agent.autoComplete = false;

    await manager.start();
    await waitFor(() => agent.waiters.has(session.id), 3000, "wait re-attached");
    expect(agent.prompts).toHaveLength(0);
    expect(store.runs.get(runId)?.status).toBe("running");
    agent.complete(session.id);
    await waitFor(
      () => onebot.texts().some((text) => text.includes("resumed answer")),
      3000,
      "resumed answer",
    );
    expect(agent.prompts).toHaveLength(0);
    expect(store.runs.get(runId)?.status).toBe("completed");
  });

  it("closes trace root and open spans as cancelled when recovery interrupts a run", async () => {
    const { store, agent, onebot, manager } = await setup();
    const queue = new SqliteRunQueue(store);
    const runId = await queue.enqueue({
      chatKey: "private:20000",
      projectId: "demo",
      actorQq: 20000,
      message: makeIncomingMessage({ text: "interrupted trace" }),
      rawText: "interrupted trace",
      profile: null,
    });
    store.runs.setSession(runId, "ses_missing_trace");
    store.runs.setStatus(runId, "running");

    await manager.start();
    await waitFor(
      () => onebot.texts().some((text) => text.includes("上次任务已中断")),
      3000,
      "interrupted notice",
    );
    const detail = store.traces.get(runId);
    expect(detail).not.toBeNull();
    expect(detail?.summary).toMatchObject({
      status: "interrupted",
      stopReason: "bridge_restart_session_missing",
      error: null,
    });
    const root = detail?.spans.find((span) => span.kind === "run");
    expect(root?.status).toBe("cancelled");
    expect(root?.endedAt).not.toBeNull();
    expect(root?.attributes).toMatchObject({
      stopReason: "bridge_restart_session_missing",
      contentStored: false,
    });
    expect(detail?.spans.every((span) => span.endedAt !== null)).toBe(true);
    expect(agent.prompts).toHaveLength(0);
  });

  it("closes orphan trace spans left open on runs that are no longer active at startup", async () => {
    const { store, manager } = await setup();
    store.runs.create({
      id: "run_orphan_terminal",
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: "ses_old",
      actorQq: 20000,
      status: "completed",
      startedAt: 100,
      finishedAt: 200,
      stopReason: null,
      error: null,
      usageJson: null,
    });
    store.traces.createSpan({
      id: "orphan_root",
      runId: "run_orphan_terminal",
      parentId: null,
      name: "run",
      kind: "run",
      status: "running",
      startedAt: 100,
      attributes: { contentStored: false },
      seq: 1,
    });
    store.traces.createSpan({
      id: "orphan_child",
      runId: "run_orphan_terminal",
      parentId: "orphan_root",
      name: "stage.lock",
      kind: "stage",
      status: "running",
      startedAt: 110,
      attributes: { contentStored: false },
      seq: 2,
    });

    await manager.start();
    const spans = store.traces.listSpans("run_orphan_terminal");
    expect(spans.every((span) => span.endedAt !== null)).toBe(true);
    expect(spans.every((span) => span.status === "ok")).toBe(true);
    expect(spans.every((span) => span.attributes.closedBy === "recovery")).toBe(true);
  });
});
