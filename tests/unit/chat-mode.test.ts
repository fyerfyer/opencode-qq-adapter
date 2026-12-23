import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHAT_PROJECT_ID, ensureChatTarget } from "../../src/chat/project.js";
import { loadConfig } from "../../src/config/loader.js";
import { PolicyEngine } from "../../src/policy/engine.js";

async function configSource(root: string, chat: string): Promise<string> {
  const path = join(root, "config.yaml");
  await writeFile(
    path,
    `
version: 2
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
storage:
  database_path: ./data/bridge.db
  inbox_dir: ./inbox
users:
  "10001":
    role: member
    projects: []
projects: {}
${chat}
`,
    "utf8",
  );
  return path;
}

describe("project-less chat mode", () => {
  it("injects a hidden @chat target for users without projects", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-chat-"));
    const path = await configSource(root, "chat:\n  enabled: true\n");
    const loaded = await loadConfig(path, { env: {}, checkPaths: false });
    const chatPath = join(root, "data", "chat");

    expect(loaded.config.chat).toMatchObject({ enabled: true, path: chatPath });
    expect(loaded.config.projects[CHAT_PROJECT_ID]).toMatchObject({
      path: chatPath,
      hidden: true,
    });

    const policy = new PolicyEngine(loaded.config);
    const actor = policy.actor(10001);
    if (actor === null) throw new Error("missing test actor");
    expect(policy.defaultProject(actor)?.id).toBe(CHAT_PROJECT_ID);
    expect(policy.canUseProject(actor, CHAT_PROJECT_ID).allowed).toBe(true);
  });

  it("does not expose @chat when the mode is disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-chat-off-"));
    const path = await configSource(root, "chat:\n  enabled: false\n");
    const loaded = await loadConfig(path, { env: {}, checkPaths: false });
    expect(loaded.config.projects[CHAT_PROJECT_ID]).toBeUndefined();
    expect(loaded.config.chat.path).toBeNull();

    const policy = new PolicyEngine(loaded.config);
    const actor = policy.actor(10001);
    if (actor === null) throw new Error("missing test actor");
    expect(policy.defaultProject(actor)).toBeNull();
  });

  it("creates the chat target directory and preserves an existing AGENTS.md", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-chat-dir-"));
    const chatPath = join(root, "chat");

    expect(ensureChatTarget(chatPath)).toBe(chatPath);
    const agentsPath = join(chatPath, "AGENTS.md");
    expect(await readFile(agentsPath, "utf8")).toContain("Q&A");
    expect(await readFile(agentsPath, "utf8")).toContain("question");

    await writeFile(agentsPath, "custom instructions\n", "utf8");
    ensureChatTarget(chatPath);
    expect(await readFile(agentsPath, "utf8")).toBe("custom instructions\n");
  });
});
