import { existsSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { AppConfig } from "../config/schema.js";
import { ensureDirectory } from "../setup/files.js";

/** Reserved internal project id for project-less Q&A. */
export const CHAT_PROJECT_ID = "@chat";

const CHAT_AGENTS = `# QQ Q&A mode

This directory is the bridge's project-less chat target.

- No project is selected. Answer the user's question directly.
- Do not create, edit, move, or delete files.
- Do not run shell commands or access directories outside this directory.
- If you need clarification, ask in plain text. Never call the question tool.
`;

export function isChatProjectId(projectId: string): boolean {
  return projectId === CHAT_PROJECT_ID;
}

/**
 * Materialize the built-in @chat target after storage paths have been
 * resolved. Keeping it in the project map lets the existing session,
 * audit and quota code paths work without nullable project IDs.
 */
export function materializeChatProject(config: AppConfig): void {
  if (!config.chat.enabled) return;
  const path = config.chat.path ?? join(dirname(config.storage.database_path), "chat");
  config.chat.path = path;
  config.projects[CHAT_PROJECT_ID] = {
    path,
    description: "Project-less Q&A",
    agent: config.chat.agent ?? config.opencode.default_agent,
    model: config.chat.model ?? config.opencode.default_model,
    hidden: true,
    managed_by: "core",
  };
}

/**
 * Create the built-in chat target directory and its agent instructions.
 * Relative paths are ignored: only the resolved configuration path is used in
 * production, and tests that construct configs directly should stay isolated.
 */
export function ensureChatTarget(path: string | null): string | null {
  if (path === null || !isAbsolute(path)) return null;
  ensureDirectory(path);
  const agentsPath = join(path, "AGENTS.md");
  if (!existsSync(agentsPath)) {
    writeFileSync(agentsPath, CHAT_AGENTS, { encoding: "utf8", mode: 0o600 });
  }
  return path;
}
