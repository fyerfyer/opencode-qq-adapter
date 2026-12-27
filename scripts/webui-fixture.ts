#!/usr/bin/env tsx
/**
 * Start an isolated admin WebUI fixture with the real Roleplay plugin, a
 * temporary database and a known password. Used for manual Playwright smoke
 * tests; never touches the production bridge data.
 */
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { BindingStore } from "../packages/roleplay/src/bindings.js";
import { MemoryDocumentStore } from "../packages/roleplay/src/memory-document.js";
import { importCard } from "../packages/roleplay/src/persona.js";
import { App } from "../src/app.js";
import { loadConfig } from "../src/config/loader.js";
import { buildLogger } from "../src/observability/logger.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { FakeAgent, FakeOneBot } from "../tests/helpers/fakes.js";

const root = await mkdtemp(join(tmpdir(), "opencode-qq-webui-"));
const dataDir = join(root, "data");
const projectPath = join(root, "project");
const personasDir = join(dataDir, "plugins", "roleplay", "personas");
const configPath = join(root, "config.yaml");
const promptRoot = join(root, "prompts");
const openCodeConfigDir = join(root, "opencode");
const skillDir = join(openCodeConfigDir, "skills", "demo");
const napcatDir = join(root, "napcat");
const napcatConfigDir = join(napcatDir, "config");
const napcatCacheDir = join(napcatDir, "cache");
const password = process.env.WEBUI_FIXTURE_PASSWORD ?? "webui-test-password";
const roleplayPath = resolve("packages/roleplay");
const uiFixturePath = resolve("tests/fixtures/plugins/ui");
const uiDemoPath = resolve("examples/ui-plugin");
await Promise.all([
  copyFile(
    resolve("packages/plugin-ui/dist/index.js"),
    resolve("tests/fixtures/plugins/ui/ui/sdk.js"),
  ),
  copyFile(resolve("packages/plugin-ui/dist/index.js"), resolve("examples/ui-plugin/ui/sdk.js")),
]);

await mkdir(projectPath, { recursive: true });
await mkdir(personasDir, { recursive: true });
await mkdir(promptRoot, { recursive: true });
await mkdir(skillDir, { recursive: true });
await mkdir(napcatConfigDir, { recursive: true });
await mkdir(napcatCacheDir, { recursive: true });
await writeFile(
  join(napcatConfigDir, "webui.json"),
  `${JSON.stringify({ host: "127.0.0.1", port: 6099, token: "fixture-napcat-token" }, null, 2)}\n`,
  "utf8",
);
await copyFile(resolve("tests/fixtures/red.png"), join(napcatCacheDir, "qrcode.png"));
await writeFile(
  join(openCodeConfigDir, "opencode.json"),
  `${JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          "fixture-local": {
            type: "local",
            command: ["node", "server.js"],
            environment: { API_TOKEN: "{env:FIXTURE_TOKEN}" },
          },
          "fixture-remote": {
            type: "remote",
            url: "https://example.com/mcp",
          },
        },
      },
      skills: [],
    },
    null,
    2,
  )}\n`,
  "utf8",
);
await writeFile(
  join(skillDir, "SKILL.md"),
  "---\nname: demo-skill\ndescription: Demo skill used by WebUI end-to-end tests\n---\n\n# Demo Skill\n\nUse this skill when testing the OpenCode resources page.\n",
  "utf8",
);
await writeFile(
  join(promptRoot, "qq-code.md"),
  "---\n# managed by opencode-qq-adapter\ndescription: QQ coding agent\nmode: primary\n---\n\nKeep replies concise.\n",
  "utf8",
);
await importCard({
  sourcePath: resolve("tests/fixtures/roleplay/blue-fat-fish.card.json"),
  personasDir,
  id: "blue-fat-fish",
  stickerRoot: join(dataDir, "plugins", "roleplay", "stickers"),
});

const stickerDir = join(dataDir, "plugins", "roleplay", "stickers", "blue-fat-fish", "happy");
await mkdir(stickerDir, { recursive: true });
await writeFile(join(stickerDir, "1.png"), await readFile(resolve("tests/fixtures/red.png")));
const sadDir = join(dataDir, "plugins", "roleplay", "stickers", "blue-fat-fish", "sad");
await mkdir(sadDir, { recursive: true });
await writeFile(join(sadDir, "1.png"), await readFile(resolve("tests/fixtures/red.png")));

const memory = new MemoryDocumentStore({
  root: join(dataDir, "plugins", "roleplay", "memory"),
  historyLimit: 20,
});
await memory.writeUser(
  { namespace: "blue-fat-fish", scope: "private:10001", actorQq: 10001 },
  [
    "# 用户记忆",
    "",
    "## 基本信息",
    "- 称呼：鱼片",
    "",
    "## 喜好",
    "- 喜欢吃白米饭",
    "- 讨厌香菜",
    "",
    "## 手动记忆",
    "- 测试记忆",
    "",
  ].join("\n"),
);

const bindings = new BindingStore(join(dataDir, "plugins", "roleplay", "roleplay.db"));
bindings.set({
  chatKey: "private:10001",
  namespace: "blue-fat-fish",
  previousProjectId: "demo",
  enabled: true,
  updatedAt: Date.now(),
});
bindings.close();

const configSource = stringify({
  version: 3,
  server: { host: "127.0.0.1", port: 0 },
  onebot: { url: "ws://127.0.0.1:1", access_token: "fixture" },
  napcat: { data_dir: napcatDir, webui_url: "http://127.0.0.1:6099" },
  opencode: {
    config_dir: openCodeConfigDir,
    service: { mode: "off", base_url: "http://127.0.0.1:1" },
    default_agent: null,
  },
  security: {
    allowed_roots: [root],
    rate_limit: {},
    budgets: {},
  },
  default_project: "demo",
  users: {
    "20000": { role: "owner", projects: ["*"] },
  },
  projects: {
    demo: {
      path: projectPath,
    },
    roleplay: {
      path: personasDir,
      description: "Roleplay personas",
      agent: "qq-code",
      hidden: true,
      managed_by: "roleplay",
    },
  },
  plugins: {
    "ui-fixture": {
      enabled: true,
      path: uiFixturePath,
    },
    "ui-demo": {
      enabled: true,
      path: uiDemoPath,
    },
    roleplay: {
      enabled: true,
      path: roleplayPath,
      options: {
        project_id: "roleplay",
        personas_dir: personasDir,
        default_persona: "blue-fat-fish",
        fallback_project: "demo",
        memory_refresh_cooldown_ms: 0,
      },
    },
  },
  notifications: { owner_alerts: { enabled: false } },
  admin: { enabled: true, allow_remote: false, session_hours: 12, login_attempts: 20 },
  logging: { level: "warn" },
  features: { images: true, files: true },
  qq: { max_reply_images: 2 },
  storage: {
    database_path: join(dataDir, "opencode-qq.db"),
    inbox_dir: join(dataDir, "inbox"),
    plugins_dir: join(dataDir, "plugins"),
    inbox_ttl_hours: 24,
  },
});
await writeFile(configPath, configSource, "utf8");

const loaded = await loadConfig(configPath, { checkPaths: true });
const config = loaded.config;
const requestedPort = Number(process.env.WEBUI_FIXTURE_PORT ?? "0");
config.server.port = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 0;
config.logging.level = "warn";
const store = new SqliteStore(":memory:");
const today = localDateKey(new Date());
const yesterday = localDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
store.audit.record({
  ts: Date.now() - 3_000,
  actorQq: null,
  chatKey: null,
  projectId: null,
  action: "admin.config.updated",
  detail: { applied: ["projects"], backup: null },
});
store.audit.record({
  ts: Date.now() - 2_000,
  actorQq: 20000,
  chatKey: "private:20000",
  projectId: "demo",
  action: "run.completed",
  detail: { runId: "run-fixture-1", durationMs: 1234 },
});
store.audit.record({
  ts: Date.now() - 1_000,
  actorQq: 20000,
  chatKey: "private:20000",
  projectId: "demo",
  action: "admin.login",
  detail: { username: "admin", fixture: true },
});
store.usage.recordPrompt(yesterday, 20000, "demo");
store.usage.addRunUsage(yesterday, 20000, "demo", {
  inputTokens: 800,
  outputTokens: 210,
  costUsd: 0.008,
});
store.usage.recordPrompt(today, 20000, "demo");
store.usage.addRunUsage(today, 20000, "demo", {
  inputTokens: 1200,
  outputTokens: 340,
  costUsd: 0.0123,
});
store.conversations.upsert({
  chatKey: "private:20000",
  projectId: "demo",
  sessionId: null,
  actorQq: 20000,
  agent: null,
  createdAt: Date.now(),
  lastActiveAt: Date.now(),
});
seedTraceFixtures(store);
const onebot = new FakeOneBot();
const agent = new FakeAgent();
agent.models.push({
  id: "opencode-go/deepseek-v4.1-flash",
  providerID: "opencode-go",
  modelID: "deepseek-v4.1-flash",
  name: "DeepSeek V4.1 Flash",
  enabled: true,
  variants: [],
  capabilities: { tools: true, input: ["text"], output: ["text"] },
});
const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "warn" } });
const app = new App(config, {
  logger,
  store,
  agent,
  onebot,
  configPath,
  adminPassword: password,
  promptRoot,
});
await app.start();
const url = `http://127.0.0.1:${app.httpPort}/admin`;
console.log(`WEBUI_URL=${url}`);
console.log(`WEBUI_PASSWORD=${password}`);
console.log(`WEBUI_DATA=${root}`);
console.log("Press Ctrl+C to stop.");

function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

const shutdown = async () => {
  await app.stop();
  store.close();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

function seedTraceFixtures(store: SqliteStore): void {
  const now = Date.now();
  const completedStart = now - 12_000;
  const completedEnd = completedStart + 9_800;
  const usage = {
    cost: 0.0123,
    tokens: { input: 1200, output: 340, reasoning: 80, cacheRead: 200, cacheWrite: 0 },
  };
  store.runs.create({
    id: "run-fixture-1",
    chatKey: "private:20000",
    projectId: "demo",
    sessionId: "ses_fixture_1",
    actorQq: 20000,
    status: "completed",
    startedAt: completedStart,
    finishedAt: completedEnd,
    stopReason: null,
    error: null,
    usageJson: JSON.stringify(usage),
  });

  let seq = 1;
  const insert = (
    span: {
      id: string;
      parentId: string | null;
      name: string;
      kind: string;
      status: string;
      startedAt: number;
      endedAt: number | null;
      attributes: Record<string, unknown>;
    },
    runId = "run-fixture-1",
  ): void => {
    store.traces.createSpan({
      id: span.id,
      runId,
      parentId: span.parentId,
      name: span.name,
      kind: span.kind as never,
      status: span.status as never,
      startedAt: span.startedAt,
      endedAt: span.endedAt,
      durationMs: span.endedAt !== null ? Math.max(0, span.endedAt - span.startedAt) : null,
      attributes: { contentStored: false, ...span.attributes },
      seq: seq++,
    });
  };

  const rootId = "fixture-span-root";
  const executionId = "fixture-span-execution";
  const llmId = "fixture-span-llm";
  const sessionId = "ses_fixture_1";
  insert({
    id: rootId,
    parentId: null,
    name: "run",
    kind: "run",
    status: "ok",
    startedAt: completedStart,
    endedAt: completedEnd,
    attributes: {
      trigger: { type: "mention" },
      contentStored: false,
      inputChars: 18,
      inputImages: 0,
      promptChars: 18,
      profilePlugins: ["roleplay"],
      pluginProfile: "roleplay",
      injectedPlugins: ["roleplay"],
      injectedChars: 520,
      originalInjectedChars: 520,
      contextTruncated: false,
      queued: true,
      agent: "qq-code",
      model: "opencode-go/deepseek-v4.1-flash",
      usage,
      phases: {
        queueWaitMs: 320,
        lockMs: 12,
        sessionMs: 180,
        promptMs: 45,
        waitMs: 8_200,
        collectMs: 60,
      },
      replyChars: 42,
    },
  });
  insert({
    id: "fixture-span-queue",
    parentId: rootId,
    name: "stage.queue.wait",
    kind: "stage",
    status: "ok",
    startedAt: completedStart,
    endedAt: completedStart + 320,
    attributes: { queued: true, contentStored: false },
  });
  insert({
    id: "fixture-span-profile",
    parentId: rootId,
    name: "plugin.resolveProfile",
    kind: "plugin",
    status: "ok",
    startedAt: completedStart + 20,
    endedAt: completedStart + 60,
    attributes: { plugins: ["roleplay"], pluginIds: ["roleplay"], contentStored: false },
  });
  insert({
    id: "fixture-span-before",
    parentId: rootId,
    name: "plugin.beforePrompt",
    kind: "plugin",
    status: "ok",
    startedAt: completedStart + 62,
    endedAt: completedStart + 120,
    attributes: {
      plugins: ["roleplay"],
      pluginIds: ["roleplay"],
      injectedChars: 520,
      originalInjectedChars: 520,
      truncated: false,
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-lock",
    parentId: rootId,
    name: "stage.lock",
    kind: "stage",
    status: "ok",
    startedAt: completedStart + 330,
    endedAt: completedStart + 342,
    attributes: { lockMs: 12, contentStored: false },
  });
  insert({
    id: "fixture-span-session",
    parentId: rootId,
    name: "stage.session",
    kind: "stage",
    status: "ok",
    startedAt: completedStart + 342,
    endedAt: completedStart + 522,
    attributes: {
      sessionId,
      agent: "qq-code",
      model: "opencode-go/deepseek-v4.1-flash",
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-prompt",
    parentId: rootId,
    name: "stage.prompt",
    kind: "stage",
    status: "ok",
    startedAt: completedStart + 522,
    endedAt: completedStart + 570,
    attributes: { sessionId, messageId: "msg_fixture_user", created: completedStart + 522 },
  });
  insert({
    id: "fixture-span-wait",
    parentId: rootId,
    name: "stage.agent.wait",
    kind: "stage",
    status: "ok",
    startedAt: completedStart + 570,
    endedAt: completedStart + 8_770,
    attributes: { sessionId, timeoutMs: 120_000, contentStored: false },
  });
  insert({
    id: executionId,
    parentId: "fixture-span-wait",
    name: "execution",
    kind: "execution",
    status: "ok",
    startedAt: completedStart + 600,
    endedAt: completedStart + 8_600,
    attributes: { sessionId, contentStored: false },
  });
  insert({
    id: llmId,
    parentId: executionId,
    name: "llm.step",
    kind: "llm",
    status: "ok",
    startedAt: completedStart + 650,
    endedAt: completedStart + 8_200,
    attributes: {
      assistantMessageId: "msg_fixture_assistant_1",
      sessionId,
      agent: "qq-code",
      model: "opencode-go/deepseek-v4.1-flash",
      providerId: "opencode-go",
      modelId: "deepseek-v4.1-flash",
      finish: "stop",
      cost: 0.0085,
      tokens: { input: 900, output: 240, reasoning: 60, cacheRead: 120, cacheWrite: 0 },
      files: ["src/app.ts"],
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-tool-read",
    parentId: llmId,
    name: "tool.read",
    kind: "tool",
    status: "ok",
    startedAt: completedStart + 1_200,
    endedAt: completedStart + 1_700,
    attributes: {
      toolName: "read",
      callId: "call_read_1",
      sessionId,
      assistantMessageId: "msg_fixture_assistant_1",
      source: "tool",
      executed: true,
      inputChars: 48,
      outputChars: 420,
      resultPartTypes: ["text"],
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-tool-mcp",
    parentId: llmId,
    name: "tool.mcp__github__search",
    kind: "tool",
    status: "ok",
    startedAt: completedStart + 1_800,
    endedAt: completedStart + 2_500,
    attributes: {
      toolName: "mcp__github__search",
      callId: "call_mcp_1",
      sessionId,
      assistantMessageId: "msg_fixture_assistant_1",
      source: "mcp",
      mcpServer: "github",
      executed: true,
      inputChars: 37,
      outputChars: 820,
      resultPartTypes: ["text"],
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-permission",
    parentId: executionId,
    name: "permission.shell",
    kind: "permission",
    status: "ok",
    startedAt: completedStart + 2_600,
    endedAt: completedStart + 5_200,
    attributes: {
      approvalRequestId: "per_fixture_1",
      action: "shell",
      sessionId,
      resources: ["git status"],
      resourceCount: 1,
      reply: "once",
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-collect",
    parentId: rootId,
    name: "stage.collect",
    kind: "stage",
    status: "ok",
    startedAt: completedStart + 8_780,
    endedAt: completedStart + 8_840,
    attributes: {
      textChars: 42,
      toolCalls: 2,
      agent: "qq-code",
      model: "opencode-go/deepseek-v4.1-flash",
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-format",
    parentId: rootId,
    name: "plugin.formatReply",
    kind: "plugin",
    status: "ok",
    startedAt: completedStart + 8_845,
    endedAt: completedStart + 8_910,
    attributes: {
      pluginId: "roleplay",
      plugins: ["roleplay"],
      segments: 3,
      suppressed: false,
      imageSegments: 1,
      replyChars: 42,
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-delivery-1",
    parentId: rootId,
    name: "delivery.text",
    kind: "delivery",
    status: "ok",
    startedAt: completedStart + 8_920,
    endedAt: completedStart + 9_050,
    attributes: {
      segmentIndex: 0,
      kind: "text",
      chars: 18,
      delayMs: 0,
      messageId: "9001",
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-delivery-2",
    parentId: rootId,
    name: "delivery.text",
    kind: "delivery",
    status: "ok",
    startedAt: completedStart + 9_060,
    endedAt: completedStart + 9_200,
    attributes: {
      segmentIndex: 1,
      kind: "text",
      chars: 20,
      delayMs: 120,
      messageId: "9002",
      contentStored: false,
    },
  });
  insert({
    id: "fixture-span-delivery-3",
    parentId: rootId,
    name: "delivery.image",
    kind: "delivery",
    status: "ok",
    startedAt: completedStart + 9_250,
    endedAt: completedStart + 9_600,
    attributes: {
      segmentIndex: 2,
      kind: "image",
      pluginId: "roleplay",
      bytes: 1_234,
      mime: "image/png",
      delayMs: 120,
      captionChars: 4,
      messageId: "9003",
      contentStored: false,
    },
  });

  seq = 1;
  const failedStart = now - 20_000;
  const failedEnd = now - 16_000;
  store.runs.create({
    id: "run-fixture-failed",
    chatKey: "private:20000",
    projectId: "roleplay",
    sessionId: "ses_fixture_failed",
    actorQq: 20000,
    status: "failed",
    startedAt: failedStart,
    finishedAt: failedEnd,
    stopReason: null,
    error: "provider.transport: ECONNREFUSED",
    usageJson: null,
  });
  const failedRootId = "fixture-span-failed-root";
  insert(
    {
      id: failedRootId,
      parentId: null,
      name: "run",
      kind: "run",
      status: "error",
      startedAt: failedStart,
      endedAt: failedEnd,
      attributes: {
        trigger: { type: "keyword", keyword: "蓝色大肥鱼" },
        contentStored: false,
        inputChars: 12,
        inputImages: 0,
        promptChars: 12,
        profilePlugins: ["roleplay"],
        pluginProfile: "roleplay",
        injectedPlugins: ["roleplay"],
        injectedChars: 300,
        contextTruncated: false,
        queued: false,
        agent: "qq-code",
        model: "opencode-go/deepseek-v4.1-flash",
        phases: {
          queueWaitMs: 10,
          lockMs: 5,
          sessionMs: 80,
          promptMs: 30,
          waitMs: 3_500,
          collectMs: 10,
        },
        error: "provider.transport: ECONNREFUSED",
      },
    },
    "run-fixture-failed",
  );
  insert(
    {
      id: "fixture-span-failed-queue",
      parentId: failedRootId,
      name: "stage.queue.wait",
      kind: "stage",
      status: "ok",
      startedAt: failedStart,
      endedAt: failedStart + 10,
      attributes: { queued: false, contentStored: false },
    },
    "run-fixture-failed",
  );
  insert(
    {
      id: "fixture-span-failed-session",
      parentId: failedRootId,
      name: "stage.session",
      kind: "stage",
      status: "ok",
      startedAt: failedStart + 15,
      endedAt: failedStart + 95,
      attributes: { sessionId: "ses_fixture_failed", contentStored: false },
    },
    "run-fixture-failed",
  );
  insert(
    {
      id: "fixture-span-failed-prompt",
      parentId: failedRootId,
      name: "stage.prompt",
      kind: "stage",
      status: "ok",
      startedAt: failedStart + 95,
      endedAt: failedStart + 125,
      attributes: { sessionId: "ses_fixture_failed", contentStored: false },
    },
    "run-fixture-failed",
  );
  insert(
    {
      id: "fixture-span-failed-wait",
      parentId: failedRootId,
      name: "stage.agent.wait",
      kind: "stage",
      status: "error",
      startedAt: failedStart + 125,
      endedAt: failedStart + 3_625,
      attributes: {
        sessionId: "ses_fixture_failed",
        error: "provider.transport: ECONNREFUSED",
      },
    },
    "run-fixture-failed",
  );
  insert(
    {
      id: "fixture-span-failed-execution",
      parentId: "fixture-span-failed-wait",
      name: "execution",
      kind: "execution",
      status: "error",
      startedAt: failedStart + 140,
      endedAt: failedStart + 3_600,
      attributes: {
        sessionId: "ses_fixture_failed",
        error: "provider.transport: ECONNREFUSED",
      },
    },
    "run-fixture-failed",
  );
  insert(
    {
      id: "fixture-span-failed-collect",
      parentId: failedRootId,
      name: "stage.collect",
      kind: "stage",
      status: "error",
      startedAt: failedStart + 3_635,
      endedAt: failedStart + 3_645,
      attributes: { error: "provider.transport: ECONNREFUSED", contentStored: false },
    },
    "run-fixture-failed",
  );
}
