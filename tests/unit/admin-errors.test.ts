import { describe, expect, it } from "vitest";
import { AdminError, mapAdminError } from "../../src/admin/errors.js";
import { ConfigEditError } from "../../src/config/editor.js";
import { EnvEditError } from "../../src/config/env-editor.js";
import { AgentFileError } from "../../src/opencode/agents/agent-file-adapter.js";
import { OpenCodeReloadBusyError } from "../../src/opencode/errors.js";
import { OpenCodeResourceError } from "../../src/opencode/resources/errors.js";

function expectMapped(
  error: unknown,
  expected: { status: number; code: string; details?: string[] | undefined },
): void {
  const mapped = mapAdminError(error);
  expect(mapped).toMatchObject({
    status: expected.status,
    code: expected.code,
    ...(expected.details !== undefined ? { details: expected.details } : {}),
  });
}

describe("mapAdminError", () => {
  it("preserves AdminError status, code and details", () => {
    const mapped = mapAdminError(new AdminError(409, "plugin_busy", "busy", ["detail"]));
    expect(mapped).toEqual({
      status: 409,
      code: "plugin_busy",
      message: "busy",
      details: ["detail"],
    });
  });

  it("maps config edit error codes to their original HTTP statuses", () => {
    const cases: Array<[string, number]> = [
      ["config_unreadable", 404],
      ["config_conflict", 409],
      ["config_not_writable", 409],
      ["config_write_failed", 500],
      ["yaml", 400],
      ["env", 400],
      ["schema", 400],
      ["semantic", 400],
      ["read", 400],
      ["mutation_failed", 400],
      ["invalid_config", 400],
    ];
    for (const [code, status] of cases) {
      const mapped = mapAdminError(new ConfigEditError(code, "message", ["detail"]));
      expect(mapped).toMatchObject({ status, code, message: "message", details: ["detail"] });
    }
  });

  it("maps env editor error codes to their original HTTP statuses", () => {
    const cases: Array<[string, number]> = [
      ["env_invalid_key", 400],
      ["env_conflict", 409],
      ["env_read_failed", 500],
      ["env_invalid_value", 400],
      ["env_write_failed", 500],
    ];
    for (const [code, status] of cases) {
      expectMapped(new EnvEditError(code, "message"), { status, code });
      expect(mapAdminError(new EnvEditError(code, "message"))?.details).toEqual([]);
    }
  });

  it("maps agent file errors and keeps the response shape without details", () => {
    const cases: Array<[string, number]> = [
      ["prompt_not_found", 404],
      ["read_failed", 500],
      ["prompt_too_large", 400],
      ["prompt_managed", 409],
      ["invalid_prompt_name", 400],
      ["invalid_backup_name", 400],
      ["backup_not_found", 404],
      ["write_failed", 500],
      ["delete_failed", 500],
    ];
    for (const [code, status] of cases) {
      const mapped = mapAdminError(new AgentFileError(code, "message"));
      expect(mapped).toMatchObject({ status, code, message: "message" });
      expect(mapped?.details).toBeUndefined();
    }
  });

  it("maps OpenCode resource errors to their original HTTP statuses", () => {
    const cases: Array<[string, number]> = [
      ["config_conflict", 409],
      ["mcp_not_found", 404],
      ["invalid_request", 400],
      ["skill_exists", 409],
      ["skill_not_found", 404],
      ["skills_read_failed", 500],
      ["opencode_config_invalid", 400],
      ["opencode_config_read_failed", 500],
      ["opencode_config_write_invalid", 500],
      ["opencode_resource_write_failed", 500],
      ["invalid_mcp_name", 400],
      ["mcp_secret_not_env", 400],
      ["invalid_skill_source", 400],
      ["invalid_skill_id", 400],
      ["skill_too_large", 400],
      ["skill_invalid", 400],
    ];
    for (const [code, status] of cases) {
      const mapped = mapAdminError(new OpenCodeResourceError(code, "message", ["detail"]));
      expect(mapped).toMatchObject({ status, code, message: "message", details: ["detail"] });
    }
  });

  it("maps reload busy errors to 409 agent_config_busy", () => {
    expect(mapAdminError(new OpenCodeReloadBusyError("busy"))).toEqual({
      status: 409,
      code: "agent_config_busy",
      message: "busy",
      details: [],
    });
  });

  it("returns null for unknown errors", () => {
    expect(mapAdminError(new Error("boom"))).toBeNull();
  });
});
