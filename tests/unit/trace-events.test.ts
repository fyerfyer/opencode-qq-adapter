import { afterEach, describe, expect, it } from "vitest";
import { buildLogger } from "../../src/observability/logger.js";
import type { TraceActiveRun } from "../../src/observability/trace.js";
import { TraceTrail } from "../../src/observability/trace.js";
import type { AgentToolCall } from "../../src/ports/agent.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { makeTestConfig } from "../helpers/fakes.js";

const disposers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
  delete process.env.TRACE_EVENT_SECRET;
});

function createRun(store: SqliteStore, id: string, startedAt = 1_000): void {
  store.runs.create({
    id,
    chatKey: "private:20000",
    projectId: "demo",
    sessionId: "ses_1",
    actorQq: 20000,
    status: "running",
    startedAt,
    finishedAt: null,
    stopReason: null,
    error: null,
    usageJson: null,
  });
}

function activeRun(runId: string, startedAt = 1_000): TraceActiveRun {
  return {
    record: {
      id: runId,
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: "ses_1",
      actorQq: 20000,
      status: "running",
      startedAt,
      finishedAt: null,
      stopReason: null,
      error: null,
      usageJson: null,
    },
    message: { text: "prompt", images: [] },
    profile: null,
    replyText: null,
  };
}

function setup(options: { content?: boolean } = {}) {
  const config = makeTestConfig({ projectPath: "/tmp/trace-events-project" });
  if (options.content === true) config.logging.store_prompt_content = true;
  const store = new SqliteStore(":memory:");
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  let clock = 1_050;
  const trail = new TraceTrail({ config, store, logger, now: () => clock });
  disposers.push(() => {
    store.close();
    logger.flush?.();
  });
  return {
    config,
    store,
    logger,
    trail,
    setClock: (value: number) => {
      clock = value;
    },
  };
}

describe("TraceTrail OpenCode event mapping", () => {
  it("records execution, llm step, tools/MCP, permission and retry spans", async () => {
    const { store, trail, setClock } = setup();
    createRun(store, "run_events");
    trail.startRun(activeRun("run_events"));
    trail.bindSession("run_events", "ses_1");

    await trail.withSpan(
      "run_events",
      { name: "stage.agent.wait", kind: "stage", attributes: { sessionId: "ses_1" } },
      () => {
        trail.observeAgentEvent({
          type: "session.execution.started",
          sessionId: "ses_1",
          data: { sessionID: "ses_1" },
          receivedAt: 1_100,
        });
        trail.observeAgentEvent({
          type: "session.step.started",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            assistantMessageID: "m1",
            agent: "qq-code",
            model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          },
          receivedAt: 1_120,
        });
        trail.observeAgentEvent({
          type: "session.tool.input.started",
          sessionId: "ses_1",
          data: { sessionID: "ses_1", id: "call_read", name: "read", assistantMessageID: "m1" },
          receivedAt: 1_130,
        });
        trail.observeAgentEvent({
          type: "session.tool.input.ended",
          sessionId: "ses_1",
          data: { sessionID: "ses_1", id: "call_read", text: '{"file":"README.md"}' },
          receivedAt: 1_135,
        });
        trail.observeAgentEvent({
          type: "session.tool.called",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_read",
            assistantMessageID: "m1",
            input: { file: "README.md" },
            executed: true,
          },
          receivedAt: 1_140,
        });
        trail.observeAgentEvent({
          type: "session.tool.progress",
          sessionId: "ses_1",
          data: { sessionID: "ses_1", id: "call_read", metadata: { progress: 1 } },
          receivedAt: 1_145,
        });
        trail.observeAgentEvent({
          type: "session.tool.success",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_read",
            assistantMessageID: "m1",
            executed: true,
            content: [
              { type: "text", text: "hello" },
              { type: "file", uri: "file:///tmp/x.png", mime: "image/png", name: "x.png" },
            ],
          },
          receivedAt: 1_150,
        });
        trail.observeAgentEvent({
          type: "session.tool.input.started",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_mcp",
            name: "search_issues",
            assistantMessageID: "m1",
          },
          receivedAt: 1_160,
        });
        trail.observeAgentEvent({
          type: "session.tool.called",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_mcp",
            assistantMessageID: "m1",
            input: { q: "bug" },
            executed: true,
          },
          receivedAt: 1_165,
        });
        trail.observeAgentEvent({
          type: "session.tool.success",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_mcp",
            assistantMessageID: "m1",
            executed: true,
            content: [{ type: "text", text: "done" }],
            metadata: { mcpServer: "github", requestId: "req-1" },
          },
          receivedAt: 1_180,
        });
        trail.observeAgentEvent({
          type: "session.tool.input.started",
          sessionId: "ses_1",
          data: { sessionID: "ses_1", id: "call_fail", name: "bash", assistantMessageID: "m1" },
          receivedAt: 1_185,
        });
        trail.observeAgentEvent({
          type: "session.tool.called",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_fail",
            assistantMessageID: "m1",
            input: { command: "ls" },
            executed: true,
          },
          receivedAt: 1_186,
        });
        trail.observeAgentEvent({
          type: "session.tool.failed",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "call_fail",
            assistantMessageID: "m1",
            executed: true,
            error: { type: "tool", message: "command failed" },
            content: [{ type: "text", text: "stderr" }],
          },
          receivedAt: 1_200,
        });
        trail.observeAgentEvent({
          type: "permission.asked",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "perm_1",
            action: "shell",
            resources: ["git status"],
            message: "allow?",
            source: { type: "tool", messageID: "m1", id: "call_perm" },
          },
          receivedAt: 1_210,
        });
        trail.observeAgentEvent({
          type: "permission.asked",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            id: "perm_2",
            action: "edit",
            resources: ["a.ts"],
          },
          receivedAt: 1_220,
        });
        trail.observeAgentEvent({
          type: "permission.replied",
          sessionId: "ses_1",
          data: { sessionID: "ses_1", requestID: "perm_1", reply: "once" },
          receivedAt: 1_230,
        });
        trail.observeAgentEvent({
          type: "permission.replied",
          sessionId: "ses_1",
          data: { sessionID: "ses_1", requestID: "perm_2", reply: "reject" },
          receivedAt: 1_240,
        });
        trail.observeAgentEvent({
          type: "session.retry.scheduled",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            assistantMessageID: "m1",
            attempt: 1,
            at: 1_250,
            error: { type: "rate_limit", message: "slow down" },
          },
          receivedAt: 1_250,
        });
        trail.observeAgentEvent({
          type: "session.retry.scheduled",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            assistantMessageID: "m1",
            attempt: 2,
            at: 1_260,
            error: { type: "rate_limit", message: "still busy" },
          },
          receivedAt: 1_260,
        });
        trail.observeAgentEvent({
          type: "session.step.ended",
          sessionId: "ses_1",
          data: {
            sessionID: "ses_1",
            assistantMessageID: "m1",
            finish: "stop",
            cost: 0.005,
            tokens: { input: 50, output: 10, reasoning: 2, cache: { read: 5, write: 1 } },
            files: ["a.ts"],
          },
          receivedAt: 1_300,
        });
        trail.observeAgentEvent({
          type: "session.execution.succeeded",
          sessionId: "ses_1",
          data: { sessionID: "ses_1" },
          receivedAt: 1_350,
        });
        setClock(1_400);
      },
    );
    trail.finishRun({
      runId: "run_events",
      status: "completed",
      finishedAt: 1_450,
      error: null,
      metadata: { agent: "qq-code", model: "opencode-go/deepseek-v4.1-flash" },
    });
    store.runs.finish("run_events", { status: "completed", finishedAt: 1_450 });

    const detail = store.traces.get("run_events");
    expect(detail).not.toBeNull();
    const spans = detail?.spans ?? [];
    const wait = spans.find((span) => span.name === "stage.agent.wait");
    const execution = spans.find((span) => span.kind === "execution");
    expect(execution?.parentId).toBe(wait?.id);
    expect(execution).toMatchObject({
      name: "execution",
      status: "ok",
      startedAt: 1_100,
      endedAt: 1_350,
      durationMs: 250,
    });
    expect(execution?.attributes).toMatchObject({
      sessionId: "ses_1",
      retries: 2,
      lastRetryAttempt: 2,
      lastRetryError: "rate_limit: still busy",
    });
    const step = spans.find((span) => span.kind === "llm");
    expect(step?.parentId).toBe(execution?.id);
    expect(step).toMatchObject({
      name: "llm.step",
      status: "ok",
      startedAt: 1_120,
      endedAt: 1_300,
    });
    expect(step?.attributes).toMatchObject({
      assistantMessageId: "m1",
      agent: "qq-code",
      model: "opencode-go/deepseek-v4.1-flash",
      finish: "stop",
      cost: 0.005,
      tokens: { input: 50, output: 10, reasoning: 2, cacheRead: 5, cacheWrite: 1 },
      files: ["a.ts"],
      contentStored: false,
    });
    expect(detail?.summary).toMatchObject({
      agent: "qq-code",
      model: "opencode-go/deepseek-v4.1-flash",
    });

    const tools = spans.filter((span) => span.kind === "tool");
    expect(tools.map((span) => span.name)).toEqual([
      "tool.read",
      "tool.search_issues",
      "tool.bash",
    ]);
    const read = tools.find((span) => span.name === "tool.read");
    expect(read?.parentId).toBe(step?.id);
    expect(read?.status).toBe("ok");
    expect(read?.attributes).toMatchObject({
      toolName: "read",
      callId: "call_read",
      source: "tool",
      executed: true,
      inputChars: '{"file":"README.md"}'.length,
      inputKeys: ["file"],
      outputChars: 5,
      resultPartTypes: ["text", "file"],
      resultFileCount: 1,
      progressEvents: 1,
    });
    expect(read?.attributes).not.toHaveProperty("inputPreview");
    expect(read?.attributes).not.toHaveProperty("outputPreview");
    expect(read?.attributes).not.toHaveProperty("resultFiles");
    const mcp = tools.find((span) => span.name === "tool.search_issues");
    expect(mcp?.status).toBe("ok");
    expect(mcp?.attributes).toMatchObject({
      source: "mcp",
      mcpServer: "github",
      metadataKeys: expect.arrayContaining(["mcpServer", "requestId"]),
      outputChars: 4,
    });
    const failed = tools.find((span) => span.name === "tool.bash");
    expect(failed?.status).toBe("error");
    expect(failed?.attributes).toMatchObject({
      error: "tool: command failed",
      executed: true,
      outputChars: 6,
    });

    const permissions = spans.filter((span) => span.kind === "permission");
    expect(permissions.map((span) => span.name)).toEqual(["permission.shell", "permission.edit"]);
    const shell = permissions.find((span) => span.name === "permission.shell");
    expect(shell?.parentId).toBe(execution?.id);
    expect(shell?.status).toBe("ok");
    expect(shell?.endedAt).toBe(1_230);
    expect(shell?.attributes).toMatchObject({
      approvalRequestId: "perm_1",
      action: "shell",
      resourceCount: 1,
      reply: "once",
      source: { type: "tool", messageId: "m1", id: "call_perm" },
    });
    expect(shell?.attributes).not.toHaveProperty("resources");
    expect(shell?.attributes).not.toHaveProperty("message");
    expect(JSON.stringify(detail)).not.toContain("git status");
    expect(JSON.stringify(detail)).not.toContain("allow?");
    const edit = permissions.find((span) => span.name === "permission.edit");
    expect(edit?.status).toBe("cancelled");
    expect(edit?.attributes).toMatchObject({ reply: "reject" });
    expect(spans.some((span) => span.endedAt === null)).toBe(false);
  });

  it("stores permission resources/message only when content storage is enabled", () => {
    const { store, trail } = setup({ content: true });
    createRun(store, "run_permission_content");
    trail.startRun(activeRun("run_permission_content"));
    trail.bindSession("run_permission_content", "ses_1");
    trail.observeAgentEvent({
      type: "permission.asked",
      sessionId: "ses_1",
      data: {
        sessionID: "ses_1",
        id: "perm_content",
        action: "shell",
        resources: ["git status"],
        message: "allow?",
      },
      receivedAt: 1_100,
    });
    const permission = store.traces
      .listSpans("run_permission_content")
      .find((span) => span.kind === "permission");
    expect(permission?.attributes).toMatchObject({
      action: "shell",
      resources: ["git status"],
      resourceCount: 1,
      message: "allow?",
    });
  });

  it("closes failed execution and step spans and records the failed root", async () => {
    const { store, trail, setClock } = setup();
    createRun(store, "run_failed_events");
    trail.startRun(activeRun("run_failed_events"));
    trail.bindSession("run_failed_events", "ses_1");
    await trail.withSpan("run_failed_events", { name: "stage.agent.wait", kind: "stage" }, () => {
      trail.observeAgentEvent({
        type: "session.execution.started",
        sessionId: "ses_1",
        data: { sessionID: "ses_1" },
        receivedAt: 1_100,
      });
      trail.observeAgentEvent({
        type: "session.step.started",
        sessionId: "ses_1",
        data: {
          sessionID: "ses_1",
          assistantMessageID: "m_fail",
          agent: "qq-code",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
        },
        receivedAt: 1_110,
      });
      trail.observeAgentEvent({
        type: "session.step.failed",
        sessionId: "ses_1",
        data: {
          sessionID: "ses_1",
          assistantMessageID: "m_fail",
          error: { type: "provider.transport", message: "ECONNREFUSED" },
          cost: 0.0005,
          tokens: { input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        receivedAt: 1_200,
      });
      trail.observeAgentEvent({
        type: "session.execution.failed",
        sessionId: "ses_1",
        data: {
          sessionID: "ses_1",
          error: { type: "provider.transport", message: "ECONNREFUSED" },
        },
        receivedAt: 1_210,
      });
      setClock(1_250);
    });
    trail.finishRun({
      runId: "run_failed_events",
      status: "failed",
      finishedAt: 1_300,
      error: "provider.transport: ECONNREFUSED",
      metadata: { agent: "qq-code", model: "opencode-go/deepseek-v4.1-flash" },
    });
    store.runs.finish("run_failed_events", {
      status: "failed",
      finishedAt: 1_300,
      error: "provider.transport: ECONNREFUSED",
    });
    const detail = store.traces.get("run_failed_events");
    expect(detail?.summary).toMatchObject({
      status: "failed",
      error: "provider.transport: ECONNREFUSED",
      agent: "qq-code",
    });
    const execution = detail?.spans.find((span) => span.kind === "execution");
    expect(execution).toMatchObject({
      status: "error",
      endedAt: 1_210,
      durationMs: 110,
    });
    expect(execution?.attributes.error).toContain("ECONNREFUSED");
    const step = detail?.spans.find((span) => span.kind === "llm");
    expect(step).toMatchObject({
      status: "error",
      endedAt: 1_200,
      durationMs: 90,
    });
    expect(step?.attributes).toMatchObject({
      error: "provider.transport: ECONNREFUSED",
      cost: 0.0005,
    });
    const root = detail?.spans.find((span) => span.kind === "run");
    expect(root).toMatchObject({ status: "error", endedAt: 1_300, durationMs: 300 });
    expect(root?.attributes.error).toContain("ECONNREFUSED");
    expect(detail?.spans.every((span) => span.endedAt !== null && span.status !== "running")).toBe(
      true,
    );
  });

  it("stores redacted previews when content storage is enabled", async () => {
    process.env.TRACE_EVENT_SECRET = "event-super-secret";
    const { config, store, trail, setClock } = setup({ content: true });
    config.logging.redact = ["TRACE_EVENT_SECRET", "password"];
    createRun(store, "run_content_events");
    trail.startRun(activeRun("run_content_events"));
    trail.bindSession("run_content_events", "ses_1");
    await trail.withSpan("run_content_events", { name: "stage.agent.wait", kind: "stage" }, () => {
      trail.observeAgentEvent({
        type: "session.execution.started",
        sessionId: "ses_1",
        data: { sessionID: "ses_1" },
        receivedAt: 1_010,
      });
      trail.observeAgentEvent({
        type: "session.step.started",
        sessionId: "ses_1",
        data: { sessionID: "ses_1", assistantMessageID: "m1", agent: "qq-code" },
        receivedAt: 1_020,
      });
      trail.observeAgentEvent({
        type: "session.tool.input.started",
        sessionId: "ses_1",
        data: { sessionID: "ses_1", id: "call_1", name: "read", assistantMessageID: "m1" },
        receivedAt: 1_030,
      });
      trail.observeAgentEvent({
        type: "session.tool.called",
        sessionId: "ses_1",
        data: {
          sessionID: "ses_1",
          id: "call_1",
          assistantMessageID: "m1",
          input: { password: "pw-raw", path: "event-super-secret.txt" },
          executed: true,
        },
        receivedAt: 1_040,
      });
      trail.observeAgentEvent({
        type: "session.tool.success",
        sessionId: "ses_1",
        data: {
          sessionID: "ses_1",
          id: "call_1",
          assistantMessageID: "m1",
          executed: true,
          content: [{ type: "text", text: "output event-super-secret ".repeat(800) }],
        },
        receivedAt: 1_050,
      });
      trail.observeAgentEvent({
        type: "session.execution.succeeded",
        sessionId: "ses_1",
        data: { sessionID: "ses_1" },
        receivedAt: 1_060,
      });
      setClock(1_100);
    });
    const tool = store.traces.listSpans("run_content_events").find((span) => span.kind === "tool");
    expect(tool).toBeDefined();
    expect(tool?.attributes.contentStored).toBe(true);
    expect(tool?.attributes.inputPreview).toContain("[redacted]");
    expect(String(tool?.attributes.inputPreview)).not.toContain("pw-raw");
    expect(String(tool?.attributes.inputPreview)).not.toContain("event-super-secret");
    expect(tool?.attributes.inputPreview).toContain("path");
    expect(String(tool?.attributes.outputPreview)).toContain("[redacted]");
    expect(String(tool?.attributes.outputPreview)).not.toContain("event-super-secret");
    expect(String(tool?.attributes.outputPreview).length).toBeLessThanOrEqual(8_000);
    expect(tool?.attributes.truncated).toBe(true);
  });

  it("ignores malformed, unmatched and unknown events without creating orphan spans", async () => {
    const { store, trail } = setup();
    createRun(store, "run_bad_events");
    trail.startRun(activeRun("run_bad_events"));
    trail.bindSession("run_bad_events", "ses_1");
    expect(() => {
      trail.observeAgentEvent({
        type: "session.execution.failed",
        sessionId: "ses_1",
        data: { error: { type: "x", message: "never started" } },
        receivedAt: 1_100,
      });
      trail.observeAgentEvent({
        type: "session.step.started",
        sessionId: "ses_1",
        data: { sessionID: "ses_1" },
        receivedAt: 1_105,
      });
      trail.observeAgentEvent({
        type: "session.step.ended",
        sessionId: "ses_1",
        data: { sessionID: "ses_1", assistantMessageID: "missing" },
        receivedAt: 1_110,
      });
      trail.observeAgentEvent({
        type: "session.tool.called",
        sessionId: "ses_1",
        data: { sessionID: "ses_1", id: "missing_call", input: {}, executed: true },
        receivedAt: 1_115,
      });
      trail.observeAgentEvent({
        type: "permission.replied",
        sessionId: "ses_1",
        data: { sessionID: "ses_1", requestID: "missing_perm", reply: "once" },
        receivedAt: 1_120,
      });
      trail.observeAgentEvent({
        type: "some.unknown.event",
        sessionId: "ses_1",
        data: { foo: "bar" },
        receivedAt: 1_125,
      });
      trail.observeAgentEvent({
        type: "session.execution.started",
        sessionId: "ses_unknown",
        data: { sessionID: "ses_unknown" },
        receivedAt: 1_130,
      });
      trail.observeAgentEvent({
        type: "session.step.started",
        sessionId: "ses_1",
        data: null as never,
        receivedAt: 1_135,
      });
      trail.observeAgentEvent({
        type: "permission.asked",
        sessionId: "ses_1",
        data: {
          sessionID: "ses_1",
          id: "perm_open",
          action: "shell",
          resources: ["echo hi"],
        },
        receivedAt: 1_140,
      });
    }).not.toThrow();
    expect(
      store.traces
        .listSpans("run_bad_events")
        .map((span) => span.kind)
        .sort(),
    ).toEqual(["permission", "run", "stage"]);
    trail.finishRun({
      runId: "run_bad_events",
      status: "interrupted",
      finishedAt: 2_000,
      stopReason: "user",
      metadata: { agent: null, model: null },
    });
    store.runs.finish("run_bad_events", {
      status: "interrupted",
      finishedAt: 2_000,
      stopReason: "user",
    });
    const detail = store.traces.get("run_bad_events");
    expect(detail?.summary).toMatchObject({
      status: "interrupted",
      stopReason: "user",
    });
    const permission = detail?.spans.find((span) => span.kind === "permission");
    expect(permission).toMatchObject({ status: "cancelled", endedAt: 2_000 });
    expect(permission?.attributes.closedBy).toBe("run_end");
    expect(detail?.spans.every((span) => span.endedAt !== null)).toBe(true);
  });

  it("attributes child sessions and keeps concurrent runs isolated", async () => {
    const { store, trail } = setup();
    createRun(store, "run_a", 1_000);
    createRun(store, "run_b", 1_000);
    trail.startRun(activeRun("run_a", 1_000));
    trail.startRun(activeRun("run_b", 1_000));
    trail.bindSession("run_a", "ses_a");
    trail.bindSession("run_b", "ses_b");
    trail.observeAgentEvent({
      type: "session.execution.started",
      sessionId: "ses_a",
      data: { sessionID: "ses_a" },
      receivedAt: 1_100,
    });
    trail.observeAgentEvent({
      type: "session.execution.started",
      sessionId: "ses_b",
      data: { sessionID: "ses_b" },
      receivedAt: 1_105,
    });
    trail.observeAgentEvent({
      type: "session.execution.started",
      sessionId: "ses_child_a",
      data: { sessionID: "ses_child_a", parentID: "ses_a" },
      receivedAt: 1_110,
    });
    trail.observeAgentEvent({
      type: "session.tool.input.started",
      sessionId: "ses_a",
      data: { sessionID: "ses_a", id: "call_a", name: "read" },
      receivedAt: 1_115,
    });
    trail.observeAgentEvent({
      type: "session.tool.input.started",
      sessionId: "ses_b",
      data: { sessionID: "ses_b", id: "call_b", name: "bash" },
      receivedAt: 1_120,
    });
    const spansA = store.traces.listSpans("run_a");
    const spansB = store.traces.listSpans("run_b");
    expect(
      spansA.filter((span) => span.kind === "execution").map((span) => span.attributes.sessionId),
    ).toEqual(["ses_a", "ses_child_a"]);
    expect(spansA.some((span) => span.attributes.sessionId === "ses_b")).toBe(false);
    expect(spansA.filter((span) => span.kind === "tool").map((span) => span.name)).toEqual([
      "tool.read",
    ]);
    expect(
      spansB.filter((span) => span.kind === "execution").map((span) => span.attributes.sessionId),
    ).toEqual(["ses_b"]);
    expect(spansB.filter((span) => span.kind === "tool").map((span) => span.name)).toEqual([
      "tool.bash",
    ]);
    expect(spansA.some((span) => span.name === "tool.bash")).toBe(false);
  });
});

describe("TraceTrail tool reconciliation", () => {
  it("parents reconciled tools to the matching step after a session recreate", () => {
    const { store, trail } = setup();
    createRun(store, "run_recreate");
    trail.startRun(activeRun("run_recreate"));
    trail.bindSession("run_recreate", "ses_old");
    trail.observeAgentEvent({
      type: "session.execution.started",
      sessionId: "ses_old",
      data: { sessionID: "ses_old" },
      receivedAt: 1_100,
    });
    trail.observeAgentEvent({
      type: "session.step.started",
      sessionId: "ses_old",
      data: {
        sessionID: "ses_old",
        assistantMessageID: "m_old",
        agent: "qq-code",
      },
      receivedAt: 1_110,
    });
    trail.bindSession("run_recreate", "ses_new");
    trail.observeAgentEvent({
      type: "session.execution.started",
      sessionId: "ses_new",
      data: { sessionID: "ses_new" },
      receivedAt: 1_200,
    });
    trail.observeAgentEvent({
      type: "session.step.started",
      sessionId: "ses_new",
      data: {
        sessionID: "ses_new",
        assistantMessageID: "m_new",
        agent: "qq-code",
      },
      receivedAt: 1_210,
    });
    trail.recordToolReconciliation("run_recreate", [
      {
        id: "call_new",
        name: "read",
        status: "completed",
        created: 1_220,
        ran: 1_225,
        completed: 1_240,
        assistantMessageId: "m_new",
      },
    ]);
    const spans = store.traces.listSpans("run_recreate");
    const oldStep = spans.find(
      (span) => span.kind === "llm" && span.attributes.assistantMessageId === "m_old",
    );
    const newStep = spans.find(
      (span) => span.kind === "llm" && span.attributes.assistantMessageId === "m_new",
    );
    const tool = spans.find((span) => span.kind === "tool");
    expect(tool?.parentId).toBe(newStep?.id);
    expect(tool?.parentId).not.toBe(oldStep?.id);
  });

  it("fills missing tools from message history without duplicating existing spans", async () => {
    const { store, trail } = setup();
    createRun(store, "run_reconcile");
    trail.startRun(activeRun("run_reconcile"));
    trail.bindSession("run_reconcile", "ses_1");
    trail.observeAgentEvent({
      type: "session.execution.started",
      sessionId: "ses_1",
      data: { sessionID: "ses_1" },
      receivedAt: 1_000,
    });
    trail.observeAgentEvent({
      type: "session.step.started",
      sessionId: "ses_1",
      data: { sessionID: "ses_1", assistantMessageID: "m1", agent: "qq-code" },
      receivedAt: 1_010,
    });
    trail.observeAgentEvent({
      type: "session.tool.input.started",
      sessionId: "ses_1",
      data: { sessionID: "ses_1", id: "call_existing", name: "read", assistantMessageID: "m1" },
      receivedAt: 1_020,
    });
    trail.observeAgentEvent({
      type: "session.tool.called",
      sessionId: "ses_1",
      data: {
        sessionID: "ses_1",
        id: "call_existing",
        assistantMessageID: "m1",
        input: { path: "a" },
        executed: true,
      },
      receivedAt: 1_025,
    });
    trail.observeAgentEvent({
      type: "session.tool.success",
      sessionId: "ses_1",
      data: {
        sessionID: "ses_1",
        id: "call_existing",
        assistantMessageID: "m1",
        executed: true,
        content: [{ type: "text", text: "already done" }],
      },
      receivedAt: 1_030,
    });
    trail.observeAgentEvent({
      type: "session.tool.input.started",
      sessionId: "ses_1",
      data: { sessionID: "ses_1", id: "call_open", name: "edit", assistantMessageID: "m1" },
      receivedAt: 1_040,
    });
    const before = store.traces.listSpans("run_reconcile");
    const existingBefore = before.find((span) => span.attributes.callId === "call_existing");
    const openBefore = before.find((span) => span.attributes.callId === "call_open");

    const calls: AgentToolCall[] = [
      {
        id: "call_existing",
        name: "read",
        status: "error",
        input: { path: "different" },
        outputPreview: "should not overwrite",
        errorPreview: "reconciled error",
        created: 2_000,
        ran: 2_010,
        completed: 2_020,
      },
      {
        id: "call_open",
        name: "edit",
        status: "completed",
        input: { file: "b.ts", password: "secret" },
        outputPreview: "edited ok",
        created: 1_035,
        ran: 1_040,
        completed: 1_050,
        assistantMessageId: "m1",
      },
      {
        id: "call_missing",
        name: "grep",
        status: "error",
        input: { pattern: "needle" },
        errorPreview: "grep exploded",
        created: 1_100,
        ran: 1_105,
        completed: 1_120,
        metadata: { mcpServer: "local" },
      },
      {
        id: "call_missing_ok",
        name: "mcp__github__issues",
        status: "completed",
        created: 1_200,
        ran: 1_210,
        completed: 1_260,
      },
    ];
    trail.recordToolReconciliation("run_reconcile", calls);

    const after = store.traces.listSpans("run_reconcile");
    const existingAfter = after.find((span) => span.attributes.callId === "call_existing");
    expect(after.filter((span) => span.attributes.callId === "call_existing")).toHaveLength(1);
    expect(existingAfter?.id).toBe(existingBefore?.id);
    expect(existingAfter).toMatchObject({
      status: "ok",
      endedAt: existingBefore?.endedAt,
      durationMs: existingBefore?.durationMs,
    });
    expect(existingAfter?.attributes.outputChars).toBe("already done".length);
    expect(existingAfter?.attributes).not.toHaveProperty("error");

    const openAfter = after.find((span) => span.attributes.callId === "call_open");
    expect(openAfter?.id).toBe(openBefore?.id);
    expect(openAfter).toMatchObject({
      status: "ok",
      endedAt: 1_050,
      durationMs: 10,
    });
    expect(openAfter?.attributes).toMatchObject({
      reconciled: true,
      outputChars: "edited ok".length,
      inputKeys: ["file", "password"],
    });

    const missing = after.find((span) => span.attributes.callId === "call_missing");
    expect(missing).toMatchObject({
      name: "tool.grep",
      kind: "tool",
      status: "error",
      startedAt: 1_105,
      endedAt: 1_120,
      durationMs: 15,
    });
    expect(missing?.attributes).toMatchObject({
      toolName: "grep",
      callId: "call_missing",
      source: "mcp",
      mcpServer: "local",
      reconciled: true,
      executed: true,
      inputChars: expect.any(Number),
      error: "grep exploded",
    });
    expect(missing?.attributes).not.toHaveProperty("inputPreview");
    const missingOk = after.find((span) => span.attributes.callId === "call_missing_ok");
    expect(missingOk).toMatchObject({
      name: "tool.mcp__github__issues",
      status: "ok",
      startedAt: 1_210,
      endedAt: 1_260,
      durationMs: 50,
    });
    expect(missingOk?.attributes).toMatchObject({ source: "mcp", mcpServer: "github" });

    const countBeforeRepeat = after.length;
    trail.recordToolReconciliation("run_reconcile", calls);
    expect(store.traces.listSpans("run_reconcile")).toHaveLength(countBeforeRepeat);
    expect(
      store.traces
        .listSpans("run_reconcile")
        .filter((span) => span.attributes.callId === "call_missing"),
    ).toHaveLength(1);
    expect(trail.recordToolReconciliation("run_missing", calls)).toBeUndefined();
    expect(trail.recordToolReconciliation("run_reconcile", [])).toBeUndefined();
  });
});
