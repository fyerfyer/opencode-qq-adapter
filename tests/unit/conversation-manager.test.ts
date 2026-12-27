import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationManager } from "../../src/conversation/manager.js";
import { AuditTrail } from "../../src/observability/audit.js";
import { buildLogger } from "../../src/observability/logger.js";
import type { PluginHost } from "../../src/plugins/host.js";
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

async function setup(maxQueued = 3, plugins?: PluginHost, maxConcurrent?: number) {
  const projectPath = await mkdtemp(join(tmpdir(), "qq-manager-"));
  const config = makeTestConfig({ projectPath, maxQueued });
  if (maxConcurrent !== undefined) config.opencode.max_concurrent_runs = maxConcurrent;
  const store = new SqliteStore(":memory:");
  const agent = new FakeAgent();
  const onebot = new FakeOneBot();
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const sender = new MessageSender(onebot, config.qq, logger);
  const audit = new AuditTrail(store, logger);
  const manager = new ConversationManager(config, store, agent, sender, logger, {
    audit,
    ...(plugins !== undefined ? { plugins } : {}),
  });
  disposers.push(async () => {
    await manager.shutdown();
    store.close();
    logger.flush?.();
  });
  return { projectPath, config, store, agent, onebot, manager };
}

function addTestAgent(agent: FakeAgent, id: string, model: string | null): void {
  agent.agents.push({
    id,
    name: id,
    description: null,
    mode: "primary",
    model,
    hidden: false,
  });
}

async function waitForCompletedRun(manager: ConversationManager, chatKey: string): Promise<void> {
  await waitFor(() => manager.status(chatKey).activeRun === null, 3000, "run completion");
}

describe("ConversationManager", () => {
  it("creates a session, runs a prompt and sends the final answer", async () => {
    const { store, agent, onebot, manager } = await setup();
    const message = makeIncomingMessage({ text: "say hello" });
    const result = await manager.submit(message, "demo");
    expect(result.accepted).toBe(true);

    await waitFor(
      () => onebot.texts().some((text) => text.includes("fake answer")),
      3000,
      "answer",
    );
    const conversation = store.conversations.get("private:20000");
    expect(conversation?.projectId).toBe("demo");
    expect(conversation?.sessionId).toMatch(/^ses_fake_/);
    expect(agent.prompts[0]?.text).toBe("say hello");
    const status = manager.status("private:20000");
    expect(status.recentRuns[0]?.status).toBe("completed");
    expect(status.activeRun).toBeNull();

    const finished = store.audit.listRecent(20).find((record) => record.action === "run.finished");
    expect(finished?.detail).toMatchObject({
      status: "completed",
      agent: "qq-code",
      model: "fake/model-a",
    });
  });

  it("selects the project agent and never passes a model to OpenCode", async () => {
    const { config, store, agent, manager } = await setup();
    config.projects.demo.agent = "qq-code";
    config.opencode.default_agent = "default-agent";
    addTestAgent(agent, "qq-code", "fake/model-c");

    await manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
    await waitFor(() => agent.sessionInputs.length === 1, 3000, "session creation");
    await waitForCompletedRun(manager, "private:20000");

    expect(agent.sessionInputs[0]).toMatchObject({ agent: "qq-code" });
    expect(agent.sessionInputs[0]).not.toHaveProperty("model");
    expect(store.conversations.get("private:20000")?.agent).toBe("qq-code");
  });

  it("falls back to opencode.default_agent when the project inherits", async () => {
    const { config, store, agent, manager } = await setup();
    config.opencode.default_agent = "default-agent";
    addTestAgent(agent, "default-agent", "fake/model-c");

    await manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
    await waitFor(() => agent.sessionInputs.length === 1, 3000, "session creation");
    await waitForCompletedRun(manager, "private:20000");

    expect(agent.sessionInputs[0]).toMatchObject({ agent: "default-agent" });
    expect(agent.sessionInputs[0]).not.toHaveProperty("model");
    expect(store.conversations.get("private:20000")?.agent).toBe("default-agent");
  });

  it("prefers a conversation agent override over the project agent", async () => {
    const { config, agent, manager } = await setup();
    config.projects.demo.agent = "qq-code";
    config.opencode.default_agent = "default-agent";
    addTestAgent(agent, "qq-code", "fake/model-c");
    addTestAgent(agent, "review", "fake/model-b");
    expect((await manager.setProject("private:20000", "demo", 20000)).ok).toBe(true);
    expect((await manager.setAgent("private:20000", "review")).ok).toBe(true);

    await manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
    await waitFor(() => agent.sessionInputs.length === 1, 3000, "session creation");
    await waitForCompletedRun(manager, "private:20000");

    expect(agent.sessionInputs[0]).toMatchObject({ agent: "review" });
    expect(agent.sessionInputs[0]).not.toHaveProperty("model");
  });

  it("switches a live session to the new agent's frontmatter model", async () => {
    const { config, store, agent, manager } = await setup();
    config.projects.demo.agent = "qq-code";
    addTestAgent(agent, "qq-code", "fake/model-a");
    await manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
    await waitFor(() => agent.prompts.length === 1, 3000, "prompt");
    await waitForCompletedRun(manager, "private:20000");
    const sessionId = store.conversations.get("private:20000")?.sessionId;

    addTestAgent(agent, "review", "fake/model-c");
    const result = await manager.setAgent("private:20000", "review");
    expect(result.ok).toBe(true);
    expect(agent.switchedAgents).toEqual([{ sessionId, agent: "review" }]);
    expect(agent.switchedModels).toEqual([{ sessionId, model: "fake/model-c" }]);
    expect(store.conversations.get("private:20000")).toMatchObject({
      agent: "review",
    });
  });

  it("applies the agent frontmatter model when switching to an existing session", async () => {
    const { config, agent, manager } = await setup();
    config.projects.demo.agent = "qq-code";
    addTestAgent(agent, "qq-code", "fake/model-a");
    addTestAgent(agent, "review", "fake/model-c");
    expect((await manager.setProject("private:20000", "demo", 20000)).ok).toBe(true);
    const session = await agent.createSession({
      directory: "/tmp",
      title: "tui",
      agent: "review",
    });

    const result = await manager.switchSession("private:20000", session);
    expect(result.ok).toBe(true);
    expect(agent.switchedModels).toEqual([{ sessionId: session.id, model: "fake/model-c" }]);
  });

  it("interrupts the active run and suppresses the final answer", async () => {
    const { store, agent, onebot, manager } = await setup();
    agent.autoComplete = false;
    await manager.submit(makeIncomingMessage({ text: "long task" }), "demo");
    await waitFor(() => agent.prompts.length === 1, 2000, "prompt");

    const result = await manager.stop("private:20000");
    expect(result.stopped).toBe(true);
    await waitFor(
      () => manager.status("private:20000").recentRuns[0]?.status === "interrupted",
      3000,
      "interrupted run",
    );
    expect(agent.interrupts).toHaveLength(1);
    expect(onebot.texts().some((text) => text.includes("fake answer"))).toBe(false);
    expect(store.runs.listRecent("private:20000", 1)[0]?.stopReason).toBe("user");
  });

  it("accepts prompts when only plugin-injected context exceeds max_prompt_chars", async () => {
    const pluginHost = {
      resolveProfile: async () => ({ profile: null, plugins: [] }),
      beforePrompt: async (message: { text: string }) => ({
        text: `${"x".repeat(12_000)}\n\n${message.text}`,
        modified: true,
        plugins: ["large-fixture"],
        truncated: false,
        injectedChars: 12_000,
        originalInjectedChars: 12_000,
      }),
    } as unknown as PluginHost;
    const { agent, manager } = await setup(3, pluginHost);

    const result = await manager.submit(makeIncomingMessage({ text: "short user text" }), "demo");
    expect(result.accepted).toBe(true);
    await waitFor(() => agent.prompts.length === 1, 3000, "prompt with injected context");
    expect(agent.prompts[0]?.text.length).toBeGreaterThan(12_000);
  });

  it("still rejects a raw user prompt beyond max_prompt_chars", async () => {
    const { manager } = await setup();
    const result = await manager.submit(makeIncomingMessage({ text: "x".repeat(9_000) }), "demo");
    expect(result.accepted).toBe(false);
    expect(manager.status("private:20000").recentRuns[0]?.stopReason).toBe("prompt_too_long");
  });

  it("rejects prompts beyond the queue limit", async () => {
    const { agent, onebot, manager } = await setup(1);
    agent.autoComplete = false;
    const first = await manager.submit(makeIncomingMessage({ id: "1", text: "first" }), "demo");
    const second = await manager.submit(makeIncomingMessage({ id: "2", text: "second" }), "demo");
    const third = await manager.submit(makeIncomingMessage({ id: "3", text: "third" }), "demo");
    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(true);
    expect(second.queued).toBe(true);
    expect(third.accepted).toBe(false);
    expect(onebot.texts().some((text) => text.includes("队列已满"))).toBe(true);
    await manager.stop("private:20000");
  });

  it("creates sessions without bridge permission rulesets", async () => {
    const { agent, manager } = await setup();
    await manager.submit(makeIncomingMessage({ id: "perm-1", text: "first" }), "demo");
    await waitFor(() => agent.prompts.length === 1, 3000, "first prompt");
    expect(agent.sessionInputs[0]).not.toHaveProperty("permissions");
  });

  it("applies an agent default model to live sessions whose resolved agent matches", async () => {
    const { config, store, agent, manager } = await setup();
    config.projects.demo.agent = "qq-code";
    await manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
    await waitFor(() => agent.prompts.length === 1, 3000, "prompt");
    await waitFor(() => manager.status("private:20000").activeRun === null, 3000, "run completion");

    const conversation = store.conversations.get("private:20000");
    expect(conversation?.sessionId).not.toBeNull();
    const result = await manager.applyAgentDefaultModel("qq-code", "fake/model-b");
    expect(result.updated).toBe(1);
    expect(agent.switchedModels).toEqual([
      { sessionId: conversation?.sessionId, model: "fake/model-b" },
    ]);
  });

  it("does not apply an agent default model to conversations resolved to another agent", async () => {
    const { config, agent, manager } = await setup();
    config.projects.demo.agent = "qq-code";
    await manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
    await waitFor(() => manager.status("private:20000").activeRun === null, 3000, "run completion");

    expect((await manager.setAgent("private:20000", "review")).ok).toBe(true);
    const result = await manager.applyAgentDefaultModel("qq-code", "fake/model-b");
    expect(result.updated).toBe(0);
    expect(agent.switchedModels).toEqual([]);
  });

  it("serializes runs from different chats that share a target directory", async () => {
    const { config, agent, manager } = await setup();
    config.users["20001"] = { role: "owner", projects: ["*"] };
    agent.autoComplete = false;

    await manager.submit(
      makeIncomingMessage({
        id: "a",
        userId: 20000,
        chat: { type: "private", userId: 20000, chatKey: "private:20000" },
        text: "first",
      }),
      "demo",
    );
    await waitFor(() => agent.prompts.length === 1, 3000, "first prompt");
    await manager.submit(
      makeIncomingMessage({
        id: "b",
        userId: 20001,
        chat: { type: "private", userId: 20001, chatKey: "private:20001" },
        text: "second",
      }),
      "demo",
    );

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(agent.prompts).toHaveLength(1);
    expect(manager.status("private:20001").activeRun?.status).toBe("running");

    const firstSession = manager.status("private:20000").activeRun?.sessionId ?? "";
    agent.complete(firstSession);
    await waitFor(() => agent.prompts.length === 2, 3000, "second prompt after release");
    const secondSession = manager.status("private:20001").activeRun?.sessionId ?? "";
    agent.complete(secondSession);
    await waitForCompletedRun(manager, "private:20001");
  });

  it("limits global concurrent runs across chats and resumes queued chats", async () => {
    const { config, agent, manager } = await setup(3, undefined, 1);
    config.users["20001"] = { role: "owner", projects: ["*"] };
    agent.autoComplete = false;

    await manager.submit(
      makeIncomingMessage({
        id: "g1",
        userId: 20000,
        chat: { type: "private", userId: 20000, chatKey: "private:20000" },
        text: "first",
      }),
      "demo",
    );
    await waitFor(() => agent.prompts.length === 1, 3000, "first prompt");
    await manager.submit(
      makeIncomingMessage({
        id: "g2",
        userId: 20001,
        chat: { type: "private", userId: 20001, chatKey: "private:20001" },
        text: "second",
      }),
      "demo",
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(agent.prompts).toHaveLength(1);
    expect(manager.status("private:20001").activeRun).toBeNull();
    expect(manager.status("private:20001").queued).toBe(1);

    const firstSession = manager.status("private:20000").activeRun?.sessionId ?? "";
    agent.complete(firstSession);
    await waitFor(() => agent.prompts.length === 2, 3000, "second prompt after global slot");
    const secondSession = manager.status("private:20001").activeRun?.sessionId ?? "";
    agent.complete(secondSession);
    await waitForCompletedRun(manager, "private:20000");
    await waitForCompletedRun(manager, "private:20001");
  });

  it("reports a failed run to QQ", async () => {
    const { agent, onebot, manager } = await setup();
    agent.failWith = "model exploded";
    await manager.submit(makeIncomingMessage({ text: "fail please" }), "demo");
    await waitFor(
      () => onebot.texts().some((text) => text.includes("处理失败")),
      3000,
      "failure message",
    );
    expect(manager.status("private:20000").recentRuns[0]?.status).toBe("failed");
  });

  it("does not report completion when the wait fails while the session is still running", async () => {
    const { agent, onebot, manager } = await setup();
    agent.waitError = new Error("Headers Timeout Error");
    await manager.submit(makeIncomingMessage({ text: "still working" }), "demo");

    await waitFor(
      () => onebot.texts().some((text) => text.includes("仍在运行")),
      3000,
      "still running failure",
    );
    expect(manager.status("private:20000").recentRuns[0]?.status).toBe("failed");
    expect(onebot.texts().some((text) => text.includes("任务已完成"))).toBe(false);
  });

  it("rejects new prompts while an OpenCode reload is in progress", async () => {
    const { manager } = await setup();
    const gate = manager.beginMaintenance();
    expect(gate.ok).toBe(true);

    const rejected = await manager.submit(makeIncomingMessage({ text: "during reload" }), "demo");
    expect(rejected.accepted).toBe(false);
    expect(rejected.reason).toContain("重载");

    manager.endMaintenance();
    const accepted = await manager.submit(makeIncomingMessage({ text: "after reload" }), "demo");
    expect(accepted.accepted).toBe(true);
  });

  it("refuses maintenance while a submission is still resolving plugin hooks", async () => {
    let entered!: () => void;
    const hookEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const hookRelease = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pluginHost = {
      resolveProfile: async () => ({ profile: null, plugins: [] }),
      beforePrompt: async (message: { text: string }) => {
        entered();
        await hookRelease;
        return {
          text: message.text,
          modified: false,
          plugins: [],
          truncated: false,
          injectedChars: 0,
          originalInjectedChars: 0,
        };
      },
    } as unknown as PluginHost;
    const { manager } = await setup(3, pluginHost);

    const submitting = manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
    await hookEntered;
    const gate = manager.beginMaintenance();
    expect(gate.ok).toBe(false);
    expect(gate.pendingSubmissions).toBe(1);

    release();
    await expect(submitting).resolves.toMatchObject({ accepted: true });
    await waitForCompletedRun(manager, "private:20000");
  });

  it("refuses to start a maintenance gate while a run is active", async () => {
    const { agent, manager } = await setup();
    agent.autoComplete = false;
    await manager.submit(makeIncomingMessage({ text: "hold" }), "demo");
    await waitFor(() => manager.activeRuns() === 1, 3000, "active run");

    const gate = manager.beginMaintenance();
    expect(gate.ok).toBe(false);
    expect(gate.activeRuns).toBe(1);
    await manager.stop("private:20000");
  });

  it("records trace spans for plugin stages, reply formatting and delivery without content", async () => {
    const pluginHost = {
      resolveProfile: async () => ({ profile: null, plugins: ["stub-profile"] }),
      beforePrompt: async (message: { text: string }) => ({
        text: `INJECTED CONTEXT\n\n${message.text}`,
        modified: true,
        plugins: ["stub-prompt"],
        truncated: false,
        injectedChars: 16,
        originalInjectedChars: 16,
      }),
      formatReply: async () => ({
        segments: [
          { kind: "text", text: "part one" },
          { kind: "text", text: "part two" },
        ],
        replyText: "part one\npart two",
      }),
      formatReplyDetailed: async () => ({
        plan: {
          segments: [
            { kind: "text", text: "part one" },
            { kind: "text", text: "part two" },
          ],
          replyText: "part one\npart two",
        },
        pluginId: "stub-format",
        warnings: [],
        error: null,
      }),
      afterRun: async () => undefined,
    } as unknown as PluginHost;
    const { store, agent, onebot, manager } = await setup(3, pluginHost);
    const result = await manager.submit(
      makeIncomingMessage({
        text: "secret user prompt",
        trigger: { type: "keyword", keyword: "蓝色大肥鱼" },
      }),
      "demo",
    );
    expect(result.accepted).toBe(true);
    await waitFor(
      () => onebot.texts().join("|").includes("part two"),
      3000,
      "formatted reply segments",
    );
    await waitForCompletedRun(manager, "private:20000");
    expect(agent.prompts[0]?.text).toContain("INJECTED CONTEXT");
    const detail = store.traces.get(result.runId);
    expect(detail).not.toBeNull();
    const { summary, spans } = detail ?? { summary: null, spans: [] };
    expect(summary).toMatchObject({
      runId: result.runId,
      status: "completed",
      trigger: { type: "keyword", keyword: "蓝色大肥鱼" },
      agent: "qq-code",
      model: "fake/model-a",
      contentStored: false,
      toolCount: 0,
    });
    expect(summary?.usage).toMatchObject({
      cost: 0.001,
      tokens: { input: 10, output: 5 },
    });
    const root = spans.find((span) => span.kind === "run");
    expect(root?.status).toBe("ok");
    expect(root?.attributes).toMatchObject({
      contentStored: false,
      trigger: { type: "keyword", keyword: "蓝色大肥鱼" },
      profilePlugins: ["stub-profile"],
      injectedPlugins: ["stub-prompt"],
      injectedChars: 16,
      agent: "qq-code",
      model: "fake/model-a",
    });
    expect(root?.attributes.phases).toMatchObject({
      queueWaitMs: expect.any(Number),
      lockMs: expect.any(Number),
      sessionMs: expect.any(Number),
      promptMs: expect.any(Number),
      waitMs: expect.any(Number),
      collectMs: expect.any(Number),
    });
    const names = spans.map((span) => span.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "run",
        "stage.queue.wait",
        "plugin.resolveProfile",
        "plugin.beforePrompt",
        "stage.lock",
        "stage.session",
        "stage.prompt",
        "stage.agent.wait",
        "stage.collect",
        "plugin.formatReply",
        "delivery.text",
      ]),
    );
    expect(spans.filter((span) => span.name === "delivery.text")).toHaveLength(2);
    for (const name of [
      "plugin.resolveProfile",
      "plugin.beforePrompt",
      "stage.lock",
      "stage.session",
      "stage.prompt",
      "stage.agent.wait",
      "plugin.formatReply",
    ]) {
      const span = spans.find((item) => item.name === name);
      expect(span?.parentId).toBe(root?.id);
      expect(span?.endedAt).not.toBeNull();
    }
    const formatSpan = spans.find((span) => span.name === "plugin.formatReply");
    expect(formatSpan?.attributes).toMatchObject({
      segments: 2,
      suppressed: false,
      imageSegments: 0,
      replyChars: "part one\npart two".length,
    });
    const deliveries = spans.filter((span) => span.name === "delivery.text");
    expect(deliveries.map((span) => span.attributes.segmentIndex)).toEqual([0, 1]);
    expect(deliveries.every((span) => span.attributes.messageId !== undefined)).toBe(true);
    expect(deliveries.every((span) => span.parentId === root?.id)).toBe(true);
    expect(spans.every((span) => span.endedAt !== null)).toBe(true);
    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain("secret user prompt");
    expect(serialized).not.toContain("INJECTED CONTEXT");
    expect(serialized).not.toContain("fake answer");
    expect(serialized).not.toContain("part one");
    expect(root?.attributes).not.toHaveProperty("userText");
    expect(root?.attributes).not.toHaveProperty("replyText");
  });

  it("writes bounded content previews and fallback delivery text when content storage is enabled", async () => {
    const { config, store, agent, onebot, manager } = await setup();
    config.logging.store_prompt_content = true;
    agent.answer = "visible answer";
    const result = await manager.submit(makeIncomingMessage({ text: "visible prompt" }), "demo");
    await waitFor(
      () => onebot.texts().some((text) => text.includes("visible answer")),
      3000,
      "visible answer",
    );
    await waitForCompletedRun(manager, "private:20000");
    const detail = store.traces.get(result.runId);
    expect(detail?.summary).toMatchObject({ contentStored: true, status: "completed" });
    const root = detail?.spans.find((span) => span.kind === "run");
    expect(root?.attributes).toMatchObject({
      contentStored: true,
      userText: "visible prompt",
      promptText: "visible prompt",
      replyText: "visible answer",
    });
    const collect = detail?.spans.find((span) => span.name === "stage.collect");
    expect(collect?.attributes.textChars).toBe("visible answer".length);
    const delivery = detail?.spans.find((span) => span.name === "delivery.text");
    expect(delivery?.attributes).toMatchObject({
      fallback: true,
      textPreview: "visible answer",
      chars: "visible answer".length,
    });
    expect(delivery?.attributes.messageId).toBeDefined();
  });
});
