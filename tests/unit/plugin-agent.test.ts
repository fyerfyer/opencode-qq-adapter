import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AuditTrail } from "../../src/observability/audit.js";
import { buildLogger } from "../../src/observability/logger.js";
import { PluginHost } from "../../src/plugins/host.js";
import type { AgentPort } from "../../src/ports/agent.js";
import { MessageSender } from "../../src/qq/sender.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { FakeOneBot, makeIncomingMessage, makeTestConfig, waitFor } from "../helpers/fakes.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}`, import.meta.url));

const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
});

interface FakeAgentState {
  agent: AgentPort;
  generateCalls: Array<{ prompt: string; signal?: AbortSignal }>;
  maxActive: number;
  slow: boolean;
}

function makeFakeAgent(options: { slow?: boolean } = {}): FakeAgentState {
  const state: FakeAgentState = {
    agent: {} as AgentPort,
    generateCalls: [],
    maxActive: 0,
    slow: options.slow === true,
  };
  let active = 0;
  state.agent = {
    async start() {},
    async stop() {},
    async health() {
      return {
        healthy: true,
        version: "2.0.32",
        url: "http://test",
        checkedAt: Date.now(),
        error: null,
      };
    },
    async createSession() {
      throw new Error("stateless utility must not create sessions");
    },
    async getSession() {
      return null;
    },
    async deleteSession() {
      throw new Error("stateless utility must not delete sessions");
    },
    async prompt() {
      throw new Error("stateless utility must not prompt sessions");
    },
    async waitForCompletion() {
      throw new Error("stateless utility must not wait sessions");
    },
    async interrupt() {
      return false;
    },
    async generateText(input) {
      state.generateCalls.push(input);
      active += 1;
      state.maxActive = Math.max(state.maxActive, active);
      try {
        if (state.slow) {
          await new Promise<void>((_resolve, reject) => {
            const abort = (): void => reject(new Error("utility aborted"));
            if (input.signal?.aborted === true) abort();
            else input.signal?.addEventListener("abort", abort, { once: true });
          });
        } else {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return { text: `reply:${input.prompt}` };
      } finally {
        active -= 1;
      }
    },
    async listPermissions() {
      return [];
    },
    async replyPermission() {},
    async listMessages() {
      return [];
    },
    async listModels() {
      return [];
    },
    async listAgents() {
      return [];
    },
    async reloadConfig() {},
    async listSessions() {
      return [];
    },
    async switchModel() {},
    async switchAgent() {},
    async getDiff() {
      return [];
    },
    subscribe() {
      return () => {};
    },
    eventStatus() {
      return { connected: true, lastEventAt: null, lastError: null };
    },
    getLastError() {
      return null;
    },
  };
  return state;
}

async function makeHost(
  plugins: Record<string, string>,
  agent?: AgentPort,
  options: { defaultAgent?: string | null } = {},
): Promise<{
  host: PluginHost;
  store: SqliteStore;
  onebot: FakeOneBot;
  root: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "qq-plugin-agent-"));
  const config = makeTestConfig({ projectPath: root });
  if (options.defaultAgent !== undefined) {
    config.opencode.default_agent = options.defaultAgent;
  }
  config.storage.plugins_dir = join(root, "plugins");
  config.plugins = Object.fromEntries(
    Object.entries(plugins).map(([id, path]) => [id, { enabled: true, path, options: {} }]),
  );
  const store = new SqliteStore(":memory:");
  const onebot = new FakeOneBot();
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const sender = new MessageSender(onebot, config.qq, logger);
  const audit = new AuditTrail(store, logger);
  const host = new PluginHost({
    config,
    logger,
    audit,
    sender,
    conversations: { getConversation: () => null },
    reservedCommands: ["ping", "help"],
    coreVersion: "0.2.0",
    ...(agent !== undefined ? { agent } : {}),
  });
  await host.start();
  disposers.push(async () => {
    await host.stop();
    store.close();
    logger.flush?.();
  });
  return { host, store, onebot, root };
}

function utilityCommand(name = "fx-utility", rawArgs = "hi") {
  const message = makeIncomingMessage({ text: `!${name} ${rawArgs}` });
  return {
    name,
    message,
    args: rawArgs.split(" ").filter(Boolean),
    rawArgs,
    actor: "owner" as const,
  };
}

describe("PluginHost utility agent", () => {
  it("runs a stateless generation without creating a session and audits usage", async () => {
    const fake = makeFakeAgent();
    const { host, store, onebot } = await makeHost(
      { "utility-fixture": fixture("utility") },
      fake.agent,
    );

    await host.dispatchCommand(utilityCommand());
    await waitFor(() => onebot.texts().includes("reply:hi"), 1000, "utility reply");

    expect(fake.generateCalls[0]?.prompt).toBe("hi");
    const audit = store.audit.listRecent(10).find((record) => record.action === "plugin.agent");
    expect(audit).toBeDefined();
    expect(audit?.detail).toMatchObject({ ok: true });
    expect(audit?.detail).not.toHaveProperty("sessionId");
    expect(JSON.stringify(audit?.detail)).toContain("fixture.utility");
    expect(JSON.stringify(audit?.detail)).toContain("costUsd");
  });

  it("does not require opencode.default_agent for utility calls", async () => {
    const fake = makeFakeAgent();
    const { host, onebot } = await makeHost({ "utility-fixture": fixture("utility") }, fake.agent, {
      defaultAgent: null,
    });
    await host.dispatchCommand(utilityCommand());
    await waitFor(() => onebot.texts().includes("reply:hi"), 1000, "utility reply");
    expect(fake.generateCalls).toHaveLength(1);
  });

  it("serializes utility runs per plugin", async () => {
    const fake = makeFakeAgent();
    const { host, onebot } = await makeHost({ "utility-fixture": fixture("utility") }, fake.agent);
    await host.dispatchCommand(utilityCommand("fx-utility-twice", ""));
    await waitFor(() => onebot.texts().includes("reply:a|reply:b"), 1000, "serialized reply");
    expect(fake.maxActive).toBe(1);
    expect(fake.generateCalls).toHaveLength(2);
  });

  it("requires the agent capability in the manifest", async () => {
    const fake = makeFakeAgent();
    const { host, onebot } = await makeHost(
      { "no-agent-fixture": fixture("no-agent") },
      fake.agent,
    );
    await host.dispatchCommand(utilityCommand("fx-no-agent", ""));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("must declare capability 'agent'")),
      1000,
      "capability denial",
    );
    expect(fake.generateCalls).toHaveLength(0);
  });

  it("reports a clear error when the bridge has no agent port", async () => {
    const { host, onebot } = await makeHost({
      "utility-fixture": fixture("utility"),
    });
    await host.dispatchCommand(utilityCommand("fx-utility-error", ""));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("utility agent is not available")),
      1000,
      "missing agent error",
    );
  });

  it("aborts an in-flight utility when its caller AbortSignal fires", async () => {
    const fake = makeFakeAgent({ slow: true });
    const { host, onebot } = await makeHost({ "utility-fixture": fixture("utility") }, fake.agent);
    await host.dispatchCommand(utilityCommand("fx-utility-signal", ""));
    await waitFor(
      () => onebot.texts().some((text) => text.startsWith("error:")),
      1000,
      "aborted utility error",
    );
    expect(fake.generateCalls).toHaveLength(1);
    expect(fake.generateCalls[0]?.signal?.aborted).toBe(true);
  });

  it("aborts in-flight utility runs when the plugin is disposed", async () => {
    const fake = makeFakeAgent({ slow: true });
    const { host, onebot } = await makeHost({ "utility-fixture": fixture("utility") }, fake.agent);
    const pending = host.dispatchCommand(utilityCommand("fx-utility-slow", ""));
    await waitFor(() => fake.generateCalls.length === 1, 1000, "slow generation started");
    await host.stop();
    await pending;
    expect(fake.generateCalls[0]?.signal?.aborted).toBe(true);
    expect(onebot.texts().some((text) => text.includes("error:"))).toBe(true);
  });
});
