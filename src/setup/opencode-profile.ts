import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Prompt } from "./prompt.js";
import type { SetupOptions } from "./types.js";

export async function resolveOpenCodeProfileDir(input: {
  prompt: Prompt | null;
  options: SetupOptions;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  configPath: string;
  reconfigure: boolean;
  configExists: boolean;
  existingConfigSource: string | null;
}): Promise<string> {
  const explicit = input.options.openCodeConfigDir?.trim();
  if (explicit && explicit.length > 0) return resolve(explicit);
  const fromEnv = input.env.OPENCODE_CONFIG_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) return resolve(fromEnv);
  if (input.reconfigure && input.configExists) {
    const existing = readExistingConfigDir(input.existingConfigSource, input.configPath);
    if (existing !== null) return existing;
  }
  const fallback = join(input.dataDir, "opencode");
  if (input.prompt !== null) {
    const answer = await input.prompt.ask("OpenCode config directory (QQ profile)", fallback);
    return resolve(answer.trim().length > 0 ? answer.trim() : fallback);
  }
  return fallback;
}

function readExistingConfigDir(source: string | null, configPath: string): string | null {
  if (source === null) return null;
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const opencode = (raw as Record<string, unknown>).opencode;
  if (opencode === null || typeof opencode !== "object" || Array.isArray(opencode)) return null;
  const value = (opencode as Record<string, unknown>).config_dir;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return resolve(dirname(configPath), trimmed);
}
