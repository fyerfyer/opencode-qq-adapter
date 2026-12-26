import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveOpenCodeConfigDir } from "../../src/opencode/paths.js";
import {
  OpenCodeConfigFileStore,
  OpenCodeMcpAdapter,
  OpenCodeResourceError,
  OpenCodeResourceService,
  OpenCodeSkillAdapter,
} from "../../src/opencode/resources/index.js";

async function setup() {
  const configDir = await mkdtemp(join(tmpdir(), "qq-opencode-resources-"));
  const service = new OpenCodeResourceService({ configDir });
  return { configDir, service };
}

describe("OpenCodeResourceService", () => {
  it("resolves config_dir before OPENCODE_CONFIG_DIR and the default config root", () => {
    expect(
      resolveOpenCodeConfigDir({
        configDir: "/tmp/configured-qq-profile",
        env: { OPENCODE_CONFIG_DIR: "/tmp/qq-profile" },
        home: "/home/user",
      }),
    ).toBe("/tmp/configured-qq-profile");
    expect(
      resolveOpenCodeConfigDir({
        env: { OPENCODE_CONFIG_DIR: "/tmp/qq-profile" },
        home: "/home/user",
      }),
    ).toBe("/tmp/qq-profile");
    expect(
      resolveOpenCodeConfigDir({ env: { XDG_CONFIG_HOME: "/tmp/xdg" }, home: "/home/user" }),
    ).toBe("/tmp/xdg/opencode");
    expect(resolveOpenCodeConfigDir({ env: {}, home: "/home/user" })).toBe(
      "/home/user/.config/opencode",
    );
  });

  it("manages local and remote MCP servers while preserving JSONC comments", async () => {
    const { configDir, service } = await setup();
    const empty = await service.snapshot();
    expect(empty.servers).toEqual({});
    expect(empty.skills.sources).toEqual([]);

    const configFile = join(configDir, "opencode.jsonc");
    await writeFile(
      configFile,
      `{\n  // keep my comment\n  "$schema": "https://opencode.ai/config.json",\n  "skills": ["./team-skills"]\n}\n`,
    );
    const before = await service.snapshot();
    const saved = await service.saveMcpServer(
      "local-tools",
      {
        type: "local",
        command: ["npx", "-y", "example-mcp"],
        environment: { TOKEN: "{env:MCP_TOKEN}", LOG_LEVEL: "info" },
      },
      before.hash,
    );
    expect(saved.backup).toContain("opencode.jsonc.bak.");
    expect(saved.resources.servers["local-tools"]).toMatchObject({ type: "local" });
    expect(saved.resources.skills.sources).toEqual(["./team-skills"]);
    const content = await readFile(configFile, "utf8");
    expect(content).toContain("// keep my comment");
    expect(content).toContain('"local-tools"');

    const remote = await service.saveMcpServer("remote-tools", {
      type: "remote",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer {env:MCP_API_KEY}" },
      oauth: false,
    });
    expect(remote.backup).toContain("opencode.jsonc.bak.");
    expect(remote.resources.servers["remote-tools"]).toMatchObject({
      type: "remote",
      oauth: false,
    });

    await expect(
      service.saveMcpServer(
        "stale",
        { type: "remote", url: "https://mcp.example.com/mcp" },
        before.hash,
      ),
    ).rejects.toMatchObject({ code: "config_conflict" });

    const badUrl = await service
      .saveMcpServer("bad-url", { type: "remote", url: "ftp://example.com" })
      .catch((error: unknown) => error);
    expect(badUrl).toBeInstanceOf(OpenCodeResourceError);
    expect(badUrl).toMatchObject({ code: "invalid_request" });

    const deleted = await service.deleteMcpServer("local-tools");
    expect(deleted.resources.servers["local-tools"]).toBeUndefined();
    await expect(service.deleteMcpServer("missing")).rejects.toMatchObject({
      code: "mcp_not_found",
    });
  });

  it("requires {env:VAR} for secret-looking MCP environment/header values", async () => {
    const { service } = await setup();
    await expect(
      service.saveMcpServer("leaky", {
        type: "local",
        command: ["echo"],
        environment: { API_TOKEN: "plain-secret" },
      }),
    ).rejects.toMatchObject({ code: "mcp_secret_not_env" });
    await expect(
      service.saveMcpServer("leaky-header", {
        type: "remote",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer sk-1234567890abcdef" },
      }),
    ).rejects.toMatchObject({ code: "mcp_secret_not_env" });
    const ok = await service.saveMcpServer("safe", {
      type: "remote",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer {env:MCP_TOKEN}" },
      environment: undefined,
    });
    expect(ok.resources.servers.safe?.url).toBe("https://mcp.example.com/mcp");
  });

  it("imports multiple MCP servers and rejects invalid entries atomically", async () => {
    const { service } = await setup();
    const imported = await service.importMcpServers({
      one: { type: "local", command: ["one"] },
      two: { type: "remote", url: "https://two.example.com/mcp" },
    });
    expect(Object.keys(imported.resources.servers).sort()).toEqual(["one", "two"]);

    const before = imported.resources;
    await expect(
      service.importMcpServers({
        three: { type: "local", command: ["three"] },
        broken: { type: "remote", url: "not-a-url" },
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const after = await service.snapshot();
    expect(Object.keys(after.servers).sort()).toEqual(["one", "two"]);
    expect(after.hash).toBe(before.hash);
  });

  it("manages skills: create, validate, toggle, edit, delete and sources", async () => {
    const { service } = await setup();
    const content = [
      "---",
      "name: Demo Skill",
      "description: Helps with demos",
      "---",
      "",
      "Follow the demo steps.",
      "",
    ].join("\n");
    const created = await service.createSkill("demo-skill", content);
    expect(created.resources.skills.installed).toHaveLength(1);
    expect(created.resources.skills.installed[0]).toMatchObject({
      id: "demo-skill",
      name: "Demo Skill",
      description: "Helps with demos",
      enabled: true,
      valid: true,
    });

    await expect(service.createSkill("demo-skill", content)).rejects.toMatchObject({
      code: "skill_exists",
    });
    const overwritten = await service.createSkill("demo-skill", content, {
      overwrite: true,
    });
    expect(overwritten.resources.skills.installed).toHaveLength(1);

    const disabled = await service.setSkillEnabled("demo-skill", false);
    expect(disabled.resources.skills.installed[0]?.enabled).toBe(false);
    expect(disabled.resources.skills.installed[0]?.content).toContain(
      "disable-model-invocation: true",
    );
    expect(disabled.resources.skills.installed[0]?.content).toContain("Follow the demo steps.");

    const enabled = await service.setSkillEnabled("demo-skill", true);
    expect(enabled.resources.skills.installed[0]?.enabled).toBe(true);

    const edited = await service.updateSkill(
      "demo-skill",
      content.replace("Helps with demos", "Helps with updated demos"),
    );
    expect(edited.backup).not.toBeNull();
    expect(edited.resources.skills.installed[0]?.description).toBe("Helps with updated demos");

    const sources = await service.saveSkillSources([
      "./team-skills",
      "https://example.com/skills/",
    ]);
    expect(sources.resources.skills.sources).toEqual([
      "./team-skills",
      "https://example.com/skills/",
    ]);
    await expect(service.saveSkillSources(["javascript:alert(1)"])).rejects.toMatchObject({
      code: "invalid_skill_source",
    });

    const deleted = await service.deleteSkill("demo-skill");
    expect(deleted.backup).not.toBeNull();
    expect(await readFile(join(deleted.backup ?? "", "SKILL.md"), "utf8")).toContain(
      "Follow the demo steps.",
    );
    expect(deleted.resources.skills.installed).toEqual([]);
    await expect(service.deleteSkill("demo-skill")).rejects.toMatchObject({
      code: "skill_not_found",
    });
  });

  it("supports flat skill files and metadata autoinvoke toggling", async () => {
    const { configDir, service } = await setup();
    const skillsDir = join(configDir, "skills");
    await mkdir(skillsDir, { recursive: true });
    const flatPath = join(skillsDir, "legacy.md");
    await writeFile(
      flatPath,
      [
        "---",
        "name: Legacy Skill",
        "description: Flat skill",
        "metadata:",
        "  opencode/autoinvoke: false",
        "  owner: team",
        "---",
        "",
        "Legacy body.",
        "",
      ].join("\n"),
      "utf8",
    );

    const initial = await service.snapshot();
    expect(initial.skills.installed).toEqual([
      expect.objectContaining({ id: "legacy", enabled: false, valid: true }),
    ]);

    const enabled = await service.setSkillEnabled("legacy", true);
    expect(enabled.resources.skills.installed[0]?.enabled).toBe(true);
    expect(enabled.resources.skills.installed[0]?.content).toContain("owner: team");
    expect(enabled.resources.skills.installed[0]?.content).not.toContain("autoinvoke");
    expect(enabled.resources.skills.installed[0]?.content).toContain("Legacy body.");

    const updated = await service.updateSkill(
      "legacy",
      "---\nname: Legacy Skill\ndescription: Updated flat skill\n---\n\nNew body.\n",
    );
    expect(updated.backup).not.toBeNull();
    expect(updated.resources.skills.installed[0]?.description).toBe("Updated flat skill");
    expect(updated.resources.skills.installed[0]?.relativePath).toBe("legacy.md");

    const deleted = await service.deleteSkill("legacy");
    expect(deleted.backup).not.toBeNull();
    expect(deleted.resources.skills.installed).toEqual([]);
  });

  it("rejects path traversal, invalid frontmatter and corrupt config files", async () => {
    const { configDir, service } = await setup();
    await expect(
      service.createSkill("../escape", "---\ndescription: x\n---\n"),
    ).rejects.toMatchObject({ code: "invalid_skill_id" });
    await expect(service.createSkill("no-frontmatter", "body only")).rejects.toMatchObject({
      code: "skill_invalid",
    });
    await expect(
      service.createSkill("no-description", "---\nname: x\n---\nbody\n"),
    ).rejects.toMatchObject({ code: "skill_invalid" });

    await writeFile(join(configDir, "opencode.json"), "{ invalid json");
    await expect(service.snapshot()).rejects.toMatchObject({
      code: "opencode_config_invalid",
    });
  });
});

describe("OpenCode resource adapters", () => {
  it("keeps MCP edits and skill sources on the same config file store", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "qq-opencode-adapters-"));
    const configFile = new OpenCodeConfigFileStore(configDir);
    const mcp = new OpenCodeMcpAdapter(configFile);
    const skills = new OpenCodeSkillAdapter(configDir, configFile);

    await mcp.save("local", { type: "local", command: ["echo"] });
    await skills.saveSources(["./skills"]);

    const loaded = await configFile.load();
    expect(mcp.readServers(loaded.json)).toMatchObject({
      local: { type: "local", command: ["echo"] },
    });
    expect(skills.readSources(loaded.json)).toEqual(["./skills"]);
    await expect(
      mcp.save("other", { type: "local", command: ["echo"] }, "stale"),
    ).rejects.toMatchObject({ code: "config_conflict" });
  });
});
