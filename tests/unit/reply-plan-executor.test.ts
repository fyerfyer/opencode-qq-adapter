import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunExecutor } from "../../src/conversation/executor.js";
import type { ResolvedReplyPlan } from "../../src/conversation/reply-plan.js";
import type { ActiveRun } from "../../src/conversation/types.js";
import { buildLogger } from "../../src/observability/logger.js";
import { MessageSender } from "../../src/qq/sender.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { FakeAgent, FakeOneBot, makeIncomingMessage, makeTestConfig } from "../helpers/fakes.js";

const disposers: Array<() => Promise<void>> = [];

afterEach(() => {
  for (const dispose of disposers.reverse()) dispose();
  disposers.length = 0;
});

async function setup(plan: ResolvedReplyPlan, providedOneBot?: FakeOneBot) {
  const root = await mkdtemp(join(tmpdir(), "qq-reply-plan-"));
  const config = makeTestConfig({ projectPath: root });
  const store = new SqliteStore(":memory:");
  const onebot = providedOneBot ?? new FakeOneBot();
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const sender = new MessageSender(onebot, config.qq, logger);
  const agent = new FakeAgent();
  agent.answer = "final answer";
  let finished: { replyText: string | null } | null = null;
  const executor = new RunExecutor(config, store, agent, sender, logger, {
    bindSession: () => undefined,
    unbindSession: () => undefined,
    formatReply: async () => plan,
    onFinished: (active) => {
      finished = { replyText: active.replyText };
    },
  });
  disposers.push(() => {
    store.close();
    logger.flush?.();
  });
  return { executor, onebot, agent, finished: () => finished, store };
}

function activeRun(): ActiveRun {
  return {
    record: {
      id: "run_reply_plan",
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: null,
      actorQq: 20000,
      status: "queued",
      startedAt: Date.now(),
      finishedAt: null,
      stopReason: null,
      error: null,
      usageJson: null,
    },
    message: makeIncomingMessage({ text: "prompt" }),
    rawText: "prompt",
    profile: null,
    abort: new AbortController(),
    stopRequested: false,
    interrupted: false,
    agentError: null,
    partialText: "",
    usage: null,
    directory: null,
    replyText: null,
  };
}

describe("ordered reply plan execution", () => {
  it("sends text, delayed text and image in order and records clean reply text", async () => {
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==",
      "base64",
    );
    const plan: ResolvedReplyPlan = {
      replyText: "第一段\n第二段\n图注",
      segments: [
        { kind: "text", text: "第一段" },
        { kind: "text", text: "第二段", delayMs: 5 },
        {
          kind: "image",
          dataUri: `base64://${image.toString("base64")}`,
          caption: "图注",
          bytes: image.length,
          mime: "image/png",
          pluginId: "fixture",
          sourcePath: "/tmp/pixel.png",
          delayMs: 5,
        },
      ],
    };
    const { executor, onebot, finished, store } = await setup(plan);
    const active = activeRun();
    store.runs.create({ ...active.record });
    await executor.execute(active.record.chatKey, active);

    expect(onebot.sent.map((message) => message.kind)).toEqual(["reply", "private", "private"]);
    expect(onebot.sent[0]?.segments).toMatchObject([{ type: "text", text: "第一段" }]);
    expect(onebot.sent[1]?.segments).toMatchObject([{ type: "text", text: "第二段" }]);
    expect(onebot.sent[2]?.segments.map((segment) => segment.type)).toEqual(["image", "text"]);
    expect(onebot.sent[2]?.segments[1]).toMatchObject({ type: "text", text: "图注" });
    expect(finished()?.replyText).toBe("第一段\n第二段\n图注");
    const spans = store.traces.listSpans("run_reply_plan");
    const root = spans.find((span) => span.kind === "run");
    const texts = spans.filter((span) => span.name === "delivery.text");
    const images = spans.filter((span) => span.name === "delivery.image");
    expect(texts).toHaveLength(2);
    expect(images).toHaveLength(1);
    expect(texts.map((span) => span.attributes.segmentIndex)).toEqual([0, 1]);
    expect(images[0]).toMatchObject({
      kind: "delivery",
      status: "ok",
      parentId: root?.id,
    });
    expect(images[0]?.attributes).toMatchObject({
      segmentIndex: 2,
      kind: "image",
      pluginId: "fixture",
      bytes: image.length,
      mime: "image/png",
      delayMs: 5,
    });
    expect(images[0]?.attributes.messageId).toEqual(expect.any(String));
    const formatSpan = spans.find((span) => span.name === "plugin.formatReply");
    expect(formatSpan?.attributes).toMatchObject({
      segments: 3,
      imageSegments: 1,
      suppressed: false,
    });
  });

  it("records pluginId/warnings on text-only plans and marks hook failures on the span", async () => {
    const onebot = new FakeOneBot();
    const successful = await mkdtemp(join(tmpdir(), "qq-reply-plan-outcome-"));
    const config = makeTestConfig({ projectPath: successful });
    const successStore = new SqliteStore(":memory:");
    const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
    const successSender = new MessageSender(onebot, config.qq, logger);
    const agent = new FakeAgent();
    agent.answer = "plain answer";
    const successExecutor = new RunExecutor(config, successStore, agent, successSender, logger, {
      bindSession: () => undefined,
      unbindSession: () => undefined,
      formatReply: async () => ({
        plan: {
          segments: [{ kind: "text", text: "第一段" }],
          warnings: ["sticker judge failed (network)"],
        },
        pluginId: "roleplay",
        warnings: ["sticker judge failed (network)"],
        error: null,
      }),
    });
    disposers.push(() => {
      successStore.close();
      logger.flush?.();
    });
    const successActive = activeRun();
    successActive.record.id = "run_outcome_ok";
    successStore.runs.create({ ...successActive.record });
    await successExecutor.execute(successActive.record.chatKey, successActive);
    expect(onebot.texts()).toContain("第一段");
    const okSpan = successStore.traces
      .listSpans("run_outcome_ok")
      .find((span) => span.name === "plugin.formatReply");
    expect(okSpan).toMatchObject({ status: "ok" });
    expect(okSpan?.attributes).toMatchObject({
      pluginId: "roleplay",
      plugins: ["roleplay"],
      segments: 1,
      warnings: ["sticker judge failed (network)"],
    });

    const failureRoot = await mkdtemp(join(tmpdir(), "qq-reply-plan-fail-"));
    const failureConfig = makeTestConfig({ projectPath: failureRoot });
    const failureStore = new SqliteStore(":memory:");
    const failureLogger = buildLogger(failureConfig, {
      env: { NODE_ENV: "test", LOG_LEVEL: "silent" },
    });
    const failureSender = new MessageSender(onebot, failureConfig.qq, failureLogger);
    const failureAgent = new FakeAgent();
    failureAgent.answer = "raw fallback answer";
    const failureExecutor = new RunExecutor(
      failureConfig,
      failureStore,
      failureAgent,
      failureSender,
      failureLogger,
      {
        bindSession: () => undefined,
        unbindSession: () => undefined,
        formatReply: async () => ({
          plan: null,
          pluginId: "broken-plugin",
          warnings: [],
          error: "hook exploded",
        }),
      },
    );
    disposers.push(() => {
      failureStore.close();
      failureLogger.flush?.();
    });
    const failActive = activeRun();
    failActive.record.id = "run_outcome_error";
    failureStore.runs.create({ ...failActive.record });
    await failureExecutor.execute(failActive.record.chatKey, failActive);
    expect(onebot.texts()).toContain("raw fallback answer");
    const failSpan = failureStore.traces
      .listSpans("run_outcome_error")
      .find((span) => span.name === "plugin.formatReply");
    expect(failSpan).toMatchObject({ status: "error" });
    expect(failSpan?.attributes).toMatchObject({
      pluginId: "broken-plugin",
      plugins: ["broken-plugin"],
      fallback: true,
      error: "hook exploded",
    });
  });

  it("continues with later segments when an image send fails", async () => {
    class FailingImageOneBot extends FakeOneBot {
      override async sendPrivate(
        userId: number,
        segments: Parameters<FakeOneBot["sendPrivate"]>[1],
      ) {
        if (segments.some((segment) => segment.type === "image")) {
          throw new Error("image upload failed");
        }
        return super.sendPrivate(userId, segments);
      }
    }
    const { executor, onebot, finished, store } = await setup(
      {
        replyText: "before\nafter",
        segments: [
          { kind: "text", text: "before" },
          {
            kind: "image",
            dataUri: "base64://AA==",
            bytes: 1,
            mime: "image/png",
            pluginId: "fixture",
            sourcePath: "/tmp/missing.png",
          },
          { kind: "text", text: "after", delayMs: 5 },
        ],
      },
      new FailingImageOneBot(),
    );
    const active = activeRun();
    store.runs.create({ ...active.record });
    await executor.execute(active.record.chatKey, active);
    expect(onebot.texts()).toEqual(["before", "after"]);
    expect(finished()?.replyText).toBe("before\nafter");
    const spans = store.traces.listSpans("run_reply_plan");
    const failedImage = spans.find((span) => span.name === "delivery.image");
    expect(failedImage?.status).toBe("error");
    expect(failedImage?.attributes).toMatchObject({
      segmentIndex: 1,
      pluginId: "fixture",
      bytes: 1,
      error: "image upload failed",
    });
    const after = spans.find(
      (span) => span.name === "delivery.text" && span.attributes.segmentIndex === 2,
    );
    expect(after?.status).toBe("ok");
  });

  it("suppresses all output for a suppress plan", async () => {
    const { executor, onebot, finished } = await setup({
      segments: [],
      suppress: true,
    });
    const active = activeRun();
    await executor.execute(active.record.chatKey, active);
    expect(onebot.sent).toEqual([]);
    expect(finished()?.replyText).toBeNull();
  });
});
