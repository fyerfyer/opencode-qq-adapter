import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { AgentUnavailableError } from "../../src/opencode/errors.js";
import { OpenCodeService } from "../../src/opencode/service.js";
import { makeTestConfig } from "../helpers/fakes.js";

async function setupExternal() {
  const root = await mkdtemp(join(tmpdir(), "qq-opencode-service-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const config = makeTestConfig({ projectPath: root });
  config.opencode.service.mode = "external";
  config.opencode.service.base_url = null;
  // Simulate the v3 schema shape where command/manage_lifecycle no longer exist.
  delete (config.opencode.service as Record<string, unknown>).command;
  delete (config.opencode.service as Record<string, unknown>).manage_lifecycle;
  const logger = pino({ level: "silent" });
  return { root, config, logger };
}

describe("OpenCodeService", () => {
  it("discovers an external service and fails with a start hint when none is running", async () => {
    const { config, logger } = await setupExternal();
    const service = new OpenCodeService(config.opencode, logger);
    await expect(service.getClient()).rejects.toThrow(AgentUnavailableError);
    await expect(service.getClient()).rejects.toThrow(
      "OpenCode service is not running. Start it with `opencode service start` (or `opencode serve --service`), or configure opencode.service.base_url.",
    );

    const health = await service.health(true);
    expect(health.healthy).toBe(false);
    expect(health.url).toBeNull();
    expect(health.error).toContain("opencode service start");
    expect(service.getLastError()).toContain("OpenCode service is not running");

    // Stopping never tries to stop a managed service and clears the callback.
    await expect(service.stop()).resolves.toBeUndefined();
  });

  it("mentions the configured profile when an external service is missing", async () => {
    const { config, logger } = await setupExternal();
    config.opencode.config_dir = "/tmp/qq-profile";
    const service = new OpenCodeService(config.opencode, logger);
    await expect(service.getClient()).rejects.toThrow(
      /OPENCODE_CONFIG_DIR=\/tmp\/qq-profile opencode serve --hostname 127\.0\.0\.1 --port 4098/,
    );
  });

  it("uses base_url in off mode and fails fast when base_url is missing", async () => {
    const { root, config, logger } = await setupExternal();
    config.opencode.service.mode = "off";
    config.opencode.service.base_url = "http://127.0.0.1:4096";
    const service = new OpenCodeService(config.opencode, logger);
    const events: Array<unknown> = [];
    service.setOnClientChanged((client) => events.push(client));
    const client = await service.getClient();
    expect(client).toBeDefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toBe(client);

    await service.stop();
    expect(events.at(-1)).toBeNull();
    const next = await service.getClient();
    expect(next).not.toBe(client);

    const missing = makeTestConfig({ projectPath: root });
    missing.opencode.service.mode = "off";
    missing.opencode.service.base_url = null;
    const broken = new OpenCodeService(missing.opencode, logger);
    await expect(broken.getClient()).rejects.toThrow("base_url is required");
    const health = await broken.health(true);
    expect(health.healthy).toBe(false);
    expect(health.error).toContain("base_url is required");
  });
});
