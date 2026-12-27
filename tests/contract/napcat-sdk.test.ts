import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { buildLogger } from "../../src/observability/logger.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { FakeNapCatServer } from "../helpers/fake-napcat.js";
import { FakeAgent, makeTestConfig, waitFor } from "../helpers/fakes.js";

const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
});

async function startApp(
  agent: FakeAgent,
  mutate?: (config: ReturnType<typeof makeTestConfig>) => void,
) {
  const server = new FakeNapCatServer();
  await server.start("test-token");
  disposers.push(async () => server.stop());

  const projectPath = await mkdtemp(join(tmpdir(), "qq-sdk-contract-"));
  const config = makeTestConfig({ projectPath });
  config.server.port = 0;
  config.onebot.url = server.url;
  config.onebot.access_token = "test-token";
  mutate?.(config);
  const store = new SqliteStore(":memory:");
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const app = new App(config, { logger, store, agent });
  await app.start();
  disposers.push(async () => {
    await app.stop();
    logger.flush?.();
  });
  await waitFor(
    () => {
      const status = app.health.onebotStatus();
      return (
        server.actions.some((action) => action.action === "get_login_info") &&
        server.actions.some((action) => action.action === "get_status") &&
        status.loginOk !== null &&
        status.online !== null
      );
    },
    5000,
    "NapCat login probe",
  );
  return { app, server };
}

interface HealthBody {
  status: string;
  onebot: {
    connected: boolean;
    mode: string;
    online: boolean | null;
    loginOk: boolean | null;
    selfId: number | null;
  };
  opencode: { healthy: boolean };
}

async function fetchHealth(app: App): Promise<HealthBody> {
  const response = await fetch(`http://127.0.0.1:${app.httpPort}/health`);
  expect(response.status).toBe(200);
  return (await response.json()) as HealthBody;
}

function messageEvent(id: number, text: string): Record<string, unknown> {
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

function actionText(params: Record<string, unknown>): string {
  const message = params.message as Array<{ type: string; data?: { text?: string } }> | undefined;
  return (message ?? [])
    .filter((segment) => segment.type === "text")
    .map((segment) => segment.data?.text ?? "")
    .join("");
}

describe("node-napcat-ts adapter over a fake NapCat websocket", () => {
  it("connects, handles !ping and reports healthy", async () => {
    const { app, server } = await startApp(new FakeAgent());
    server.sendEvent(messageEvent(1, "!ping"));
    await waitFor(
      () => server.actions.some((action) => action.action === "send_private_msg"),
      5000,
      "pong action",
    );
    const send = server.actions.find((action) => action.action === "send_private_msg");
    expect(actionText(send?.params ?? {})).toBe("pong");

    const health = await fetchHealth(app);
    expect(health.onebot).toMatchObject({
      connected: true,
      mode: "forward",
      selfId: 10000,
      online: true,
      loginOk: true,
    });
    expect(health.opencode.healthy).toBe(true);
    expect(health.status).toBe("ok");
  });

  it("degrades health when get_status reports QQ offline and recovers", async () => {
    const { app, server } = await startApp(new FakeAgent(), (config) => {
      config.onebot.login_probe_ms = 50;
    });
    server.online = false;
    await waitFor(
      () => {
        const status = app.health.onebotStatus();
        return status.online === false && status.loginOk === false;
      },
      3000,
      "offline OneBot status",
    );
    const offline = await fetchHealth(app);
    expect(offline.status).toBe("degraded");
    expect(offline.onebot).toMatchObject({
      connected: true,
      online: false,
      loginOk: false,
    });
    expect(
      server.actions.some(
        (action) =>
          action.action === "get_status" &&
          (action.response as { online?: boolean } | null)?.online === false,
      ),
    ).toBe(true);

    server.online = true;
    await waitFor(
      () => {
        const status = app.health.onebotStatus();
        return status.online === true && status.loginOk === true;
      },
      3000,
      "online OneBot recovery",
    );
    const online = await fetchHealth(app);
    expect(online.status).toBe("ok");
    expect(online.onebot).toMatchObject({ online: true, loginOk: true });
  });

  it("treats get_status action failures as degraded and recovers on the next probe", async () => {
    const { app, server } = await startApp(new FakeAgent(), (config) => {
      config.onebot.login_probe_ms = 50;
    });
    server.getStatusFailure = "get_status failed";
    await waitFor(
      () => {
        const status = app.health.onebotStatus();
        return status.online === null && status.loginOk === false;
      },
      3000,
      "failed get_status probe",
    );
    const degraded = await app.health.snapshot();
    expect(degraded.status).toBe("degraded");
    expect(degraded.onebot).toMatchObject({
      connected: true,
      online: null,
      loginOk: false,
    });

    server.getStatusFailure = null;
    await waitFor(
      () => {
        const status = app.health.onebotStatus();
        return status.online === true && status.loginOk === true;
      },
      3000,
      "get_status recovery",
    );
    const recovered = await app.health.snapshot();
    expect(recovered.status).toBe("ok");
    expect(recovered.onebot).toMatchObject({ online: true, loginOk: true });
  });

  it("runs a prompt through the SDK and sends the final answer", async () => {
    const agent = new FakeAgent();
    agent.answer = "answer-via-sdk";
    const { server } = await startApp(agent);
    server.sendEvent(messageEvent(2, "please use the sdk"));
    await waitFor(
      () =>
        server.actions.some(
          (action) =>
            action.action === "send_private_msg" &&
            actionText(action.params).includes("answer-via-sdk"),
        ),
      5000,
      "answer action",
    );
    const send = server.actions.find(
      (action) =>
        action.action === "send_private_msg" &&
        actionText(action.params).includes("answer-via-sdk"),
    );
    expect(actionText(send?.params ?? {})).toContain("answer-via-sdk");
    expect(agent.prompts[0]?.text).toBe("please use the sdk");
  });

  it("honours the access token", async () => {
    const server = new FakeNapCatServer();
    await server.start("correct-token");
    disposers.push(async () => server.stop());
    const projectPath = await mkdtemp(join(tmpdir(), "qq-sdk-token-"));
    const config = makeTestConfig({ projectPath });
    config.server.port = 0;
    config.onebot.url = server.url;
    config.onebot.access_token = "wrong-token";
    const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
    const app = new App(config, {
      logger,
      store: new SqliteStore(":memory:"),
      agent: new FakeAgent(),
    });
    disposers.push(async () => {
      await app.stop();
      logger.flush?.();
    });
    await app.start();
    const health = await app.health.snapshot();
    expect(health.onebot.connected).toBe(false);
  });
});
