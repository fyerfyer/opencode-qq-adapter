import { readdirSync } from "node:fs";
import { join } from "node:path";
import { agentFileOwnership } from "../opencode/agents/agent-file-adapter.js";
import { backupFile, ensureDirectory, readTextIfExists, writePublicFile } from "../util/files.js";
import { SetupError } from "./errors.js";

export const QQ_CODE_AGENT_ID = "qq-code";
const CUSTOM_AGENT_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface AgentInstallResult {
  path: string;
  warnings: string[];
}

/**
 * OpenCode V2 loads global Markdown agents from `~/.config/opencode/agents/`.
 * A dedicated primary agent keeps QQ-specific response rules and safety
 * defaults out of the user's normal TUI agent.
 */
export function renderQqCodeAgent(): string {
  return `---
# managed by opencode-qq-adapter
description: QQ remote coding agent
mode: primary
permissions:
  - action: external_directory
    resource: "*"
    effect: deny
  - action: read
    resource: "*.env"
    effect: deny
  - action: read
    resource: "*.env.*"
    effect: deny
  - action: shell
    resource: "sudo *"
    effect: deny
---

You are an expert software engineering agent running through a QQ chat.

- Work directly in the target directory. Read the relevant files and understand existing patterns before editing.
- Prefer minimal, focused changes and preserve the project's style.
- Run relevant tests, type checks, or linters when available; report failures honestly.
- Never claim a change works without verification.
- Follow the permission system and never try to bypass a denied operation.
- Do not reveal secrets, tokens, .env contents, or internal session IDs.
- Reply in the user's language.
- Keep answers concise. QQ renders limited Markdown; prefer short paragraphs and small code blocks.
- If the user sends an image, inspect it before acting.
- To send an image back, use the \`qq_send_image\` tool with a path inside the current target directory.
- When the user asks for a file, report, or generated document, write it to the target directory and send it with \`qq_send_file\`. Do not paste the entire file into the chat unless they explicitly ask for inline content.
- If a decision is needed, ask one clear question in plain text instead of guessing. Do not call the \`question\` tool; QQ cannot answer interactive prompts.
`;
}

export function installQqCodeAgent(openCodeConfigDir: string): AgentInstallResult {
  const warnings: string[] = [];
  const agentsDir = join(openCodeConfigDir, "agents");
  ensureDirectory(agentsDir);
  const path = join(agentsDir, `${QQ_CODE_AGENT_ID}.md`);
  const content = renderQqCodeAgent();
  const existing = readTextIfExists(path);
  if (existing !== null && existing !== content) {
    const backup = backupFile(path);
    if (backup !== null) warnings.push(`Backed up existing QQ agent to ${backup}`);
  }
  writePublicFile(path, content);
  return { path, warnings };
}

export function validateCustomAgentId(value: string): string {
  const id = value.trim();
  if (!CUSTOM_AGENT_FILE_PATTERN.test(id)) {
    throw new SetupError(
      "invalid",
      `Invalid OpenCode agent ID: '${value}'. Use letters, numbers, dot, dash or underscore.`,
    );
  }
  return id;
}

/** List flat `agents/*.md` files in the OpenCode config directory as agent IDs. */
export function listAgentFiles(openCodeConfigDir: string): string[] {
  const agentsDir = join(openCodeConfigDir, "agents");
  try {
    return readdirSync(agentsDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".md") &&
          CUSTOM_AGENT_FILE_PATTERN.test(entry.name.slice(0, -3)),
      )
      .map((entry) => entry.name.slice(0, -3))
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

export function renderCustomAgent(id: string): string {
  const safeId = validateCustomAgentId(id);
  return `---
description: Custom agent ${safeId}
mode: primary
---

You are the OpenCode agent \`${safeId}\` running through a QQ chat.

- Work directly in the target directory and follow the project's existing patterns.
- Reply in the user's language and keep answers concise for QQ.
- Never reveal secrets, tokens, or .env contents.
`;
}

export function installCustomAgent(
  openCodeConfigDir: string,
  rawId: string,
  options: { force?: boolean } = {},
): AgentInstallResult {
  const id = validateCustomAgentId(rawId);
  const warnings: string[] = [];
  const agentsDir = join(openCodeConfigDir, "agents");
  ensureDirectory(agentsDir);
  const path = join(agentsDir, `${id}.md`);
  const content = renderCustomAgent(id);
  const existing = readTextIfExists(path);
  if (existing !== null && existing !== content) {
    const ownership = agentFileOwnership(`${id}.md`, existing);
    if (ownership.owner === "plugin" && options.force !== true) {
      throw new SetupError(
        "invalid",
        `Agent file ${path} is managed by ${ownership.managedBy ?? "a plugin"}; pass --force to overwrite it.`,
      );
    }
    const backup = backupFile(path);
    if (backup !== null) warnings.push(`Backed up existing agent ${path} to ${backup}`);
  }
  if (existing !== content) writePublicFile(path, content);
  return { path, warnings };
}
