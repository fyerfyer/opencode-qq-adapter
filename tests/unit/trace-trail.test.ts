import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationManager } from "../../src/conversation/manager.js";
import { buildLogger } from "../../src/observability/logger.js";
import type { TraceActiveRun } from "../../src/observability/trace.js";
import { TraceTrail } from "../../src/observability/trace.js";
import type { StorePort } from "../../src/ports/store.js";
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
  delete process.env.TRACE_TEST_SECRET_ENV;
});

function makeLogger(config: ReturnType<typeof makeTestConfig>): Logger {
  return buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
}

function createRun(
  store: SqliteStore,
  id: string,
  overrides: Partial<{
    status: "running" | "completed" | "failed" | "interrupted";
    startedAt: number;
    finishedAt: number | null;
  }> = {},
): void {
  store.runs.create({
    id,
    chatKey: "private:20000",
    projectId: "demo",
    sessionId: "ses_1",
    actorQq: 20000,
    status: overrides.status ?? "running",
    startedAt: overrides.startedAt ?? 1_000,
    finishedAt: overrides.finishedAt ?? null,
    stopReason: null,
    error: null,
    usageJson: null,
  });
}

function activeRun(runId: string, overrides: Partial<TraceActiveRun> = {}): TraceActiveRun {
  return {
    record: {
      id: runId,
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: "ses_1",
      actorQq: 20000,
      status: "running",
      startedAt: 1_000,
      finishedAt: null,
      stopReason: null,
      error: null,
      usageJson: null,
    },
    message: { text: "secret prompt text", images: [{}, {}] },
    profile: { directory: "/tmp/project" },
    replyText: null,
    agentName: "qq-code",
    modelRef: "fake/model-a",
    ...overrides,
  };
}

async function withFileStore<T>(
  fn: (context: {
    store: SqliteStore;
    dbPath: string;
    config: ReturnType<typeof makeTestConfig>;
    logger: Logger;
  }) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "qq-trace-"));
  const dbPath = join(root, "trace.db");
  const config = makeTestConfig({ projectPath: root });
  const store = new SqliteStore(dbPath);
  const logger = makeLogger(config);
  disposers.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
    logger.flush?.();
  });
  return fn({ store, dbPath, config, logger });
}

function rawAttributeJson(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .prepare("SELECT attributes_json FROM trace_spans ORDER BY run_id, seq")
      .all() as Array<{ attributes_json: string }>;
    return rows.map((row) => row.attributes_json);
  } finally {
    db.close();
  }
}

describe("TraceTrail lifecycle", () => {
  it("records root, pre-queue plugin, stage, event, format and delivery spans", async () => {
    const config = makeTestConfig({ projectPath: "/tmp/trace-project" });
    const store = new SqliteStore(":memory:");
    const logger = makeLogger(config);
    disposers.push(() => {
      store.close();
      logger.flush?.();
    });
    let clock = 1_020;
    createRun(store, "run_lifecycle", { startedAt: 1_000 });
    const trail = new TraceTrail({ config, store, logger, now: () => clock });
    trail.prepareSubmission("run_lifecycle", {
      trigger: { type: "keyword", keyword: "蓝色大肥鱼" },
      queued: true,
      inputChars: 18,
      inputImages: 2,
      promptChars: 30,
      userText: "secret prompt text",
      promptText: "injected secret prompt",
      profileResolve: {
        plugins: ["roleplay"],
        startedAt: 1_005,
        endedAt: 1_015,
        durationMs: 10,
      },
      beforePrompt: {
        plugins: ["roleplay"],
        injectedChars: 100,
        originalInjectedChars: 120,
        truncated: false,
        startedAt: 1_016,
        endedAt: 1_026,
        durationMs: 10,
      },
    });
    trail.startRun(activeRun("run_lifecycle"));
    trail.bindSession("run_lifecycle", "ses_1");

    await trail.withSpan(
      "run_lifecycle",
      { name: "stage.agent.wait", kind: "stage", attributes: { sessionId: "ses_1" } },
      async () => {
        trail.observeAgentEvent({
          type: "session.execution.started",
          sessionId: "ses_1",
          data: { sessionID: "ses_1" },
          receivedAt: 1_030,
        });
        trail.observeAgentEvent({
          type: "session.step.started",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            assistantMessageID: "msg_a1",
            agent: "qq-code",
            model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          },
          receivedAt: 1_035,
        });
        trail.observeAgentEvent({
          type: "session.tool.input.started",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_read_1",
            name: "read",
            assistantMessageID: "msg_a1",
          },
          receivedAt: 1_040,
        });
        trail.observeAgentEvent({
          type: "session.tool.called",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_read_1",
            assistantMessageID: "msg_a1",
            input: { file: "TOP_SECRET_TOOL_INPUT" },
            executed: true,
          },
          receivedAt: 1_045,
        });
        trail.observeAgentEvent({
          type: "session.tool.success",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_read_1",
            assistantMessageID: "msg_a1",
            executed: true,
            content: [{ type: "text", text: "TOP_SECRET_TOOL_OUTPUT" }],
          },
          receivedAt: 1_050,
        });
        trail.observeAgentEvent({
          type: "session.step.ended",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            assistantMessageID: "msg_a1",
            finish: "stop",
            cost: 0.004,
            tokens: {
              input: 100,
              output: 20,
              reasoning: 5,
              cache: { read: 10, write: 0 },
            },
            files: ["src/app.ts"],
          },
          receivedAt: 1_200,
        });
        trail.observeAgentEvent({
          type: "session.execution.succeeded",
          sessionId: "ses_1",
          data: { sessionID: "ses_1" },
          receivedAt: 1_300,
        });
        clock = 1_400;
      },
    );
    await trail.withSpan(
      "run_lifecycle",
      { name: "plugin.formatReply", kind: "plugin" },
      () => undefined,
    );
    await trail.withSpan(
      "run_lifecycle",
      {
        name: "delivery.text",
        kind: "delivery",
        attributes: { segmentIndex: 0, chars: 17, textPreview: "final secret reply" },
      },
      () => undefined,
    );
    clock = 1_500;
    trail.finishRun({
      runId: "run_lifecycle",
      status: "completed",
      finishedAt: 3_000,
      usage: {
        cost: 0.01,
        tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 10, cacheWrite: 0 },
      },
      metadata: { agent: "qq-code", model: "opencode-go/deepseek-v4.1-flash" },
      phases: {
        queueWaitMs: 20,
        lockMs: 10,
        sessionMs: 50,
        promptMs: 30,
        waitMs: 970,
        collectMs: 15,
      },
      replyText: "final secret reply",
    });
    store.runs.finish("run_lifecycle", { status: "completed", finishedAt: 3_000 });

    const detail = store.traces.get("run_lifecycle");
    expect(detail).not.toBeNull();
    const { summary, spans } = detail ?? { summary: null, spans: [] };
    expect(summary).toMatchObject({
      runId: "run_lifecycle",
      status: "completed",
      agent: "qq-code",
      model: "opencode-go/deepseek-v4.1-flash",
      trigger: { type: "keyword", keyword: "蓝色大肥鱼" },
      durationMs: 2_000,
      contentStored: false,
    });
    expect(summary?.usage).toEqual({
      cost: 0.01,
      tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 10, cacheWrite: 0 },
    });
    const byName = (name: string) => spans.filter((span) => span.name === name);
    const root = spans.find((span) => span.kind === "run");
    expect(root).toBeDefined();
    expect(root?.startedAt).toBe(1_000);
    expect(root?.endedAt).toBe(3_000);
    expect(root?.durationMs).toBe(2_000);
    expect(root?.status).toBe("ok");
    expect(root?.attributes).toMatchObject({
      contentStored: false,
      inputChars: 18,
      inputImages: 2,
      promptChars: 30,
      profilePlugins: ["roleplay"],
      pluginProfile: "roleplay",
      injectedPlugins: ["roleplay"],
      injectedChars: 100,
      contextTruncated: false,
      queued: true,
      agent: "qq-code",
      model: "opencode-go/deepseek-v4.1-flash",
      replyChars: 18,
      phases: {
        queueWaitMs: 20,
        lockMs: 10,
        sessionMs: 50,
        promptMs: 30,
        waitMs: 970,
        collectMs: 15,
      },
    });
    const queue = byName("stage.queue.wait")[0];
    expect(queue).toMatchObject({ parentId: root?.id, status: "ok", startedAt: 1_000 });
    const profileSpan = byName("plugin.resolveProfile")[0];
    expect(profileSpan).toMatchObject({ kind: "plugin", parentId: root?.id, status: "ok" });
    expect(profileSpan?.attributes).toMatchObject({ plugins: ["roleplay"] });
    const beforeSpan = byName("plugin.beforePrompt")[0];
    expect(beforeSpan?.attributes).toMatchObject({
      plugins: ["roleplay"],
      injectedChars: 100,
      originalInjectedChars: 120,
    });
    const wait = byName("stage.agent.wait")[0];
    const execution = byName("execution")[0];
    expect(execution?.parentId).toBe(wait?.id);
    expect(execution?.status).toBe("ok");
    const step = byName("llm.step")[0];
    expect(step?.parentId).toBe(execution?.id);
    expect(step?.attributes).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash",
      finish: "stop",
      cost: 0.004,
      tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 10, cacheWrite: 0 },
      files: ["src/app.ts"],
    });
    const tool = byName("tool.read")[0];
    expect(tool?.parentId).toBe(step?.id);
    expect(tool?.status).toBe("ok");
    expect(tool?.attributes).toMatchObject({
      toolName: "read",
      callId: "call_read_1",
      source: "tool",
      executed: true,
      inputChars: expect.any(Number),
      outputChars: "TOP_SECRET_TOOL_OUTPUT".length,
    });
    expect(byName("plugin.formatReply")[0]?.parentId).toBe(root?.id);
    const delivery = byName("delivery.text")[0];
    expect(delivery?.parentId).toBe(root?.id);
    expect(delivery?.attributes).toMatchObject({ segmentIndex: 0, chars: 17 });
    expect(root?.attributes.contentStored).toBe(false);
    for (const span of spans) {
      expect(span.attributes.contentStored).toBe(false);
    }
    expect(spans.some((span) => span.endedAt === null)).toBe(false);

    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain("secret prompt text");
    expect(serialized).not.toContain("injected secret prompt");
    expect(serialized).not.toContain("final secret reply");
    expect(serialized).not.toContain("TOP_SECRET_TOOL_INPUT");
    expect(serialized).not.toContain("TOP_SECRET_TOOL_OUTPUT");
    expect(root?.attributes).not.toHaveProperty("userText");
    expect(root?.attributes).not.toHaveProperty("promptText");
    expect(root?.attributes).not.toHaveProperty("replyText");
    expect(tool?.attributes).not.toHaveProperty("inputPreview");
    expect(tool?.attributes).not.toHaveProperty("outputPreview");
  });
});

describe("TraceTrail privacy and bounds", () => {
  it("does not persist content by default in trace_spans rows", async () => {
    await withFileStore(async ({ store, dbPath, config, logger }) => {
      createRun(store, "run_privacy");
      const trail = new TraceTrail({ config, store, logger });
      trail.prepareSubmission("run_privacy", {
        trigger: { type: "mention" },
        queued: false,
        inputChars: 18,
        inputImages: 0,
        promptChars: 18,
        userText: "USER_SECRET_TEXT",
        promptText: "PROMPT_SECRET_TEXT",
      });
      trail.startRun(activeRun("run_privacy", { message: { text: "USER_SECRET_TEXT" } }));
      trail.bindSession("run_privacy", "ses_1");
      await trail.withSpan(
        "run_privacy",
        {
          name: "delivery.text",
          kind: "delivery",
          attributes: {
            textPreview: "REPLY_SECRET_TEXT",
            input: "SECRET_TOOL_INPUT",
            output: "SECRET_TOOL_OUTPUT",
            chars: 17,
          },
        },
        () => undefined,
      );
      trail.finishRun({
        runId: "run_privacy",
        status: "completed",
        finishedAt: 2_000,
        metadata: { agent: "qq-code", model: "fake/model-a" },
        replyText: "REPLY_SECRET_TEXT",
      });
      const rows = rawAttributeJson(dbPath);
      expect(rows.length).toBeGreaterThanOrEqual(3);
      for (const json of rows) {
        expect(json).not.toContain("USER_SECRET_TEXT");
        expect(json).not.toContain("PROMPT_SECRET_TEXT");
        expect(json).not.toContain("REPLY_SECRET_TEXT");
        expect(json).not.toContain("SECRET_TOOL_INPUT");
        expect(json).not.toContain("SECRET_TOOL_OUTPUT");
      }
      const parsed = rows.map((json) => JSON.parse(json) as Record<string, unknown>);
      for (const attrs of parsed) {
        expect(attrs.contentStored).toBe(false);
      }
      expect(parsed[0]?.replyChars).toBe("REPLY_SECRET_TEXT".length);
    });
  });

  it("stores bounded redacted previews when store_prompt_content is enabled", async () => {
    await withFileStore(async ({ store, dbPath, config, logger }) => {
      config.logging.store_prompt_content = true;
      config.logging.redact = ["TRACE_TEST_SECRET_ENV", "customToken", "apiKey"];
      process.env.TRACE_TEST_SECRET_ENV = "env-super-secret";
      createRun(store, "run_content");
      const trail = new TraceTrail({ config, store, logger });
      const longUser = `env-super-secret ${"U".repeat(9_000)}`;
      trail.prepareSubmission("run_content", {
        trigger: { type: "reply" },
        queued: false,
        inputChars: longUser.length,
        inputImages: 0,
        promptChars: longUser.length,
        userText: longUser,
        promptText: longUser,
      });
      trail.startRun(activeRun("run_content", { message: { text: longUser } }));
      await trail.withSpan(
        "run_content",
        {
          name: "tool.read",
          kind: "tool",
          attributes: {
            password: "pw-secret",
            nested: {
              token: "tok-secret",
              customToken: "custom-secret",
              apiKey: "api-secret",
              authorization: "Bearer raw",
              tokens: { input: 5, output: 2 },
            },
            message: "uses env-super-secret",
            inputPreview: `${"P".repeat(9_500)} env-super-secret`,
            blob: Array.from({ length: 100 }, (_, index) => `${index}:${"Z".repeat(700)}`),
          },
        },
        () => undefined,
      );
      const longReply = `env-super-secret ${"R".repeat(9_000)}`;
      trail.finishRun({
        runId: "run_content",
        status: "failed",
        finishedAt: 2_000,
        error: `provider failed env-super-secret ${"E".repeat(700)}`,
        metadata: { agent: "qq-code", model: "fake/model-a" },
        replyText: longReply,
      });

      const rows = rawAttributeJson(dbPath);
      for (const json of rows) {
        expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(32 * 1024);
        expect(json).not.toContain("env-super-secret");
        expect(json).not.toContain("pw-secret");
        expect(json).not.toContain("tok-secret");
        expect(json).not.toContain("custom-secret");
        expect(json).not.toContain("api-secret");
      }
      const parsed = rows.map((json) => JSON.parse(json) as Record<string, unknown>);
      const root = parsed[0];
      const toolSpan = parsed.find((attrs) => attrs.password === "[redacted]");
      expect(root?.contentStored).toBe(true);
      expect(root?.truncated).toBe(true);
      const userTextPreview = typeof root?.userText === "string" ? root.userText : "";
      const replyTextPreview = typeof root?.replyText === "string" ? root.replyText : "";
      const errorPreview = typeof root?.error === "string" ? root.error : "";
      expect(userTextPreview.length).toBeGreaterThan(0);
      expect(userTextPreview.length).toBeLessThanOrEqual(8_000);
      expect(replyTextPreview).toContain("[redacted]");
      expect(errorPreview.length).toBeLessThanOrEqual(500);
      expect(errorPreview).toContain("[redacted]");
      expect(toolSpan).toBeDefined();
      expect(toolSpan?.nested).toMatchObject({
        token: "[redacted]",
        customToken: "[redacted]",
        apiKey: "[redacted]",
        authorization: "[redacted]",
        tokens: { input: 5, output: 2 },
      });
      expect(toolSpan?.message).toBe("uses [redacted]");
      const toolInputPreview =
        typeof toolSpan?.inputPreview === "string" ? toolSpan.inputPreview : "";
      expect(toolInputPreview.length).toBeGreaterThan(0);
      expect(toolInputPreview.length).toBeLessThanOrEqual(8_000);
      expect(toolSpan?.truncated).toBe(true);
      const serializedRoot = JSON.stringify(root);
      expect(Buffer.byteLength(serializedRoot, "utf8")).toBeLessThanOrEqual(32 * 1024);
    });
  });
});

describe("TraceTrail resilience", () => {
  it("caps spans per run and warns once", async () => {
    const config = makeTestConfig({ projectPath: "/tmp/trace-project" });
    const store = new SqliteStore(":memory:");
    const logger = makeLogger(config);
    const warn = vi.spyOn(logger, "warn");
    disposers.push(() => {
      store.close();
      logger.flush?.();
    });
    createRun(store, "run_cap");
    const trail = new TraceTrail({ config, store, logger, now: () => 1_100 });
    trail.startRun(activeRun("run_cap"));
    for (let index = 0; index < 505; index += 1) {
      await trail.withSpan("run_cap", { name: `stage.${index}`, kind: "stage" }, () => index);
    }
    const spans = store.traces.listSpans("run_cap");
    expect(spans.length).toBeLessThanOrEqual(500);
    expect(spans.some((span) => span.name === "stage.504")).toBe(false);
    const root = spans.find((span) => span.kind === "run");
    expect(root?.attributes.truncated).toBe(true);
    const limitWarnings = warn.mock.calls.filter((call) =>
      String(call[1] ?? "").includes("Trace span limit reached"),
    );
    expect(limitWarnings).toHaveLength(1);
  });

  it("sanitizes circular, binary and unsupported attribute values", async () => {
    const config = makeTestConfig({ projectPath: "/tmp/trace-project" });
    const store = new SqliteStore(":memory:");
    const logger = makeLogger(config);
    disposers.push(() => {
      store.close();
      logger.flush?.();
    });
    createRun(store, "run_sanitize");
    const trail = new TraceTrail({ config, store, logger, now: () => 1_100 });
    trail.startRun(activeRun("run_sanitize"));
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;
    await expect(
      trail.withSpan(
        "run_sanitize",
        {
          name: "stage.sanitize",
          kind: "stage",
          attributes: {
            circular,
            big: 123n,
            fn: () => 1,
            bytes: new Uint8Array([1, 2, 3]),
            nested: [undefined, Number.NaN, Number.POSITIVE_INFINITY],
          },
        },
        () => "ok",
      ),
    ).resolves.toBe("ok");
    const span = store.traces
      .listSpans("run_sanitize")
      .find((item) => item.name === "stage.sanitize");
    expect(span?.status).toBe("ok");
    expect(span?.attributes.truncated).toBe(true);
    expect(span?.attributes.circular).toMatchObject({ name: "loop", self: "[circular]" });
    expect(span?.attributes.big).toBe("123");
    expect(span?.attributes.bytes).toMatchObject({ type: "binary", bytes: 3 });
    expect(span?.attributes.nested).toEqual([null, null, null]);
    expect(span?.attributes).not.toHaveProperty("fn");
    expect(() => JSON.stringify(span?.attributes)).not.toThrow();
  });

  it("never lets trace failures break withSpan or the run/link", async () => {
    const projectPath = await mkdtemp(join(tmpdir(), "qq-trace-resilience-"));
    const config = makeTestConfig({ projectPath });
    const store = new SqliteStore(":memory:");
    const logger = makeLogger(config);
    const warn = vi.spyOn(logger, "warn");
    disposers.push(async () => {
      store.close();
      await rm(projectPath, { recursive: true, force: true });
      logger.flush?.();
    });
    const brokenTraces: StorePort["traces"] = {
      ...store.traces,
      createSpan: () => {
        throw new Error("trace storage unavailable");
      },
      updateSpan: () => {
        throw new Error("trace storage unavailable");
      },
    };
    const brokenStore: StorePort = { ...store, traces: brokenTraces };
    const trail = new TraceTrail({ config, store: brokenStore, logger });
    const result = await trail.withSpan("run_missing", { name: "s", kind: "stage" }, () => 42);
    expect(result).toBe(42);
    expect(() =>
      trail.observeAgentEvent({
        type: "session.execution.started",
        sessionId: "ses_x",
        data: {},
        receivedAt: 1_000,
      }),
    ).not.toThrow();

    const agent = new FakeAgent();
    agent.answer = "reply despite trace failure";
    const onebot = new FakeOneBot();
    const sender = new MessageSender(onebot, config.qq, logger);
    const manager = new ConversationManager(config, brokenStore, agent, sender, logger, {
      trace: trail,
    });
    try {
      const submitted = await manager.submit(makeIncomingMessage({ text: "hello" }), "demo");
      expect(submitted.accepted).toBe(true);
      await waitFor(
        () => onebot.texts().some((text) => text.includes("reply despite trace failure")),
        3_000,
        "reply sent",
      );
      expect(brokenStore.runs.get(submitted.runId)?.status).toBe("completed");
    } finally {
      await manager.shutdown();
    }
    expect(
      warn.mock.calls.some((call) => String(call[1] ?? "").includes("Trace recording failed")),
    ).toBe(true);
  });

  it("closes orphan open spans for inactive runs but keeps active runs open", async () => {
    const config = makeTestConfig({ projectPath: "/tmp/trace-project" });
    const store = new SqliteStore(":memory:");
    const logger = makeLogger(config);
    disposers.push(() => {
      store.close();
      logger.flush?.();
    });
    createRun(store, "run_terminal", { status: "completed", startedAt: 100, finishedAt: 200 });
    store.traces.createSpan({
      id: "terminal_root",
      runId: "run_terminal",
      parentId: null,
      name: "run",
      kind: "run",
      status: "running",
      startedAt: 100,
      attributes: { contentStored: false },
      seq: 1,
    });
    store.traces.createSpan({
      id: "terminal_child",
      runId: "run_terminal",
      parentId: "terminal_root",
      name: "stage.lock",
      kind: "stage",
      status: "running",
      startedAt: 110,
      attributes: { contentStored: false },
      seq: 2,
    });
    createRun(store, "run_stale", { status: "running", startedAt: 300 });
    store.traces.createSpan({
      id: "stale_root",
      runId: "run_stale",
      parentId: null,
      name: "run",
      kind: "run",
      status: "running",
      startedAt: 300,
      attributes: { contentStored: false },
      seq: 1,
    });
    createRun(store, "run_active", { status: "running", startedAt: 500 });
    const trail = new TraceTrail({ config, store, logger, now: () => 600 });
    trail.startRun(
      activeRun("run_active", {
        record: {
          id: "run_active",
          chatKey: "private:20000",
          projectId: "demo",
          sessionId: "ses_1",
          actorQq: 20000,
          status: "running",
          startedAt: 500,
          finishedAt: null,
          stopReason: null,
          error: null,
          usageJson: null,
        },
      }),
    );
    const closed = trail.closeOrphanSpans();
    expect(closed).toBe(3);
    const terminalSpans = store.traces.listSpans("run_terminal");
    expect(terminalSpans.every((span) => span.status === "ok" && span.endedAt !== null)).toBe(true);
    expect(terminalSpans.every((span) => span.attributes.closedBy === "recovery")).toBe(true);
    const stale = store.traces.listSpans("run_stale")[0];
    expect(stale).toMatchObject({ status: "cancelled", endedAt: 600 });
    expect(stale?.attributes.closedBy).toBe("recovery");
    const activeRoot = store.traces.listSpans("run_active").find((span) => span.kind === "run");
    expect(activeRoot?.endedAt).toBeNull();
    expect(activeRoot?.status).toBe("running");
  });
});
