import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { buildLogger } from "../../src/observability/logger.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { FakeAgent, FakeOneBot, makeTestConfig, waitFor } from "../helpers/fakes.js";

const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
});

async function startApp(options: { chat?: boolean; projects?: string[] } = {}) {
  const projectPath = await mkdtemp(join(tmpdir(), "qq-management-"));
  const config = makeTestConfig({ projectPath, chat: options.chat });
  if (options.projects !== undefined) {
    config.users["20000"].projects = [...options.projects];
  }
  config.server.port = 0;
  config.qq.progress_delay_ms = 60_000;
  const store = new SqliteStore(":memory:");
  const agent = new FakeAgent();
  const onebot = new FakeOneBot();
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const app = new App(config, { logger, store, agent, onebot });
  await app.start();
  disposers.push(async () => {
    await app.stop();
    logger.flush?.();
  });
  return { app, agent, onebot, projectPath };
}

let nextId = 100;
function messageEvent(text: string): Record<string, unknown> {
  const id = nextId++;
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: 10000,
    post_type: "message",
    message_type: "private",
    sub_type: "friend",
    message_id: id,
    user_id: 20000,
    message: [{ type: "text", data: { text } }],
    raw_message: text,
    sender: { user_id: 20000, nickname: "Tester" },
  };
}

describe("QQ management commands", () => {
  it("switches agent for a new session and restores an old session", async () => {
    const { app, agent, onebot, projectPath } = await startApp();
    agent.answer = "ok";

    onebot.emit(messageEvent("!use demo"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("已切换到项目")),
      3000,
      "project",
    );

    onebot.emit(messageEvent("!model fake/model-b"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("未知命令：!model")),
      3000,
      "removed model command",
    );

    onebot.emit(messageEvent("!agent build"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("已切换 agent：build")),
      3000,
      "agent switch",
    );
    expect(app.conversations.getConversation("private:20000")?.agent).toBe("build");

    onebot.emit(messageEvent("hello"));
    await waitFor(() => onebot.texts().some((text) => text.includes("ok")), 3000, "answer");
    expect(agent.sessionInputs[0]).not.toHaveProperty("model");
    expect(agent.sessionInputs[0]?.agent).toBe("build");

    const firstSession = app.conversations.getConversation("private:20000")?.sessionId;
    expect(firstSession).toBeTruthy();

    onebot.emit(messageEvent("!new"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("已清除当前会话")),
      3000,
      "new session",
    );
    expect(agent.deletedSessions).toContain(firstSession);
    onebot.emit(messageEvent("second"));
    await waitFor(
      () => onebot.texts().filter((text) => text.includes("ok")).length >= 2,
      3000,
      "second answer",
    );
    const secondSession = app.conversations.getConversation("private:20000")?.sessionId;
    expect(secondSession).toBeTruthy();
    expect(secondSession).not.toBe(firstSession);

    const tuiSession = await agent.createSession({ directory: projectPath, title: "tui session" });
    onebot.emit(messageEvent("!sessions"));
    await waitFor(() => onebot.texts().some((text) => text.includes("最近会话")), 3000, "sessions");

    onebot.emit(messageEvent(`!switch ${tuiSession.id.slice(0, 12)}`));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("已切换会话")),
      3000,
      "switch session",
    );
    expect(app.conversations.getConversation("private:20000")?.sessionId).toBe(tuiSession.id);
  });

  it("still lists available agents with !agent list", async () => {
    const { onebot } = await startApp();
    onebot.emit(messageEvent("!use demo"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("已切换到项目")),
      3000,
      "project",
    );
    onebot.emit(messageEvent("!agent list"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("可用 agent")),
      3000,
      "agent list",
    );
  });

  it("tells the user when a prompt is queued behind an active run", async () => {
    const { app, agent, onebot } = await startApp();
    agent.autoComplete = false;

    onebot.emit(messageEvent("first"));
    await waitFor(() => agent.prompts.length === 1, 3000, "first prompt");
    onebot.emit(messageEvent("second"));

    await waitFor(
      () => onebot.texts().some((text) => text.includes("已排队")),
      3000,
      "queue acknowledgement",
    );

    const sessionId = app.conversations.status("private:20000").activeRun?.sessionId ?? "";
    agent.complete(sessionId);
    await waitFor(
      () => onebot.texts().some((text) => text.includes("fake answer")),
      3000,
      "final answer",
    );
  });

  it("falls back to project-less chat for a user without projects", async () => {
    const { app, agent, onebot, projectPath } = await startApp({
      chat: true,
      projects: [],
    });

    onebot.emit(messageEvent("hello"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("问答模式")),
      3000,
      "chat mode notice",
    );
    await waitFor(() => agent.prompts.length === 1, 3000, "chat prompt");

    expect(app.conversations.getConversation("private:20000")?.projectId).toBe("@chat");
    expect(agent.sessionInputs[0]?.directory).toBe(join(projectPath, ".qq-chat"));
    expect(agent.prompts[0]?.text).toBe("hello");
    expect(agent.sessionInputs[0]).not.toHaveProperty("permissions");

    onebot.emit(messageEvent("!use @chat"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("已进入问答模式")),
      3000,
      "chat project announcement",
    );
  });

  it("restricts config reload to owner/admin", async () => {
    const { app, onebot } = await startApp();
    app.config.users["30000"] = {
      role: "member",
      projects: ["demo"],
      limits: {},
    };
    onebot.emit({
      ...messageEvent("!reload"),
      user_id: 30000,
      sender: { user_id: 30000, nickname: "Member" },
    });
    await waitFor(
      () => onebot.texts().some((text) => text.includes("只有 owner/admin 可以热加载配置")),
      3000,
      "reload restriction",
    );
  });
});
