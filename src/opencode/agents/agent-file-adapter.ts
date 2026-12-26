import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { backupFile } from "../../util/files.js";
import { resolveOpenCodeConfigDir } from "../paths.js";

const FILE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/;
const MAX_PROMPT_BYTES = 512 * 1024;
const CORE_OWNER = "opencode-qq-adapter";
const MANAGED_MARKER = /^#\s*managed by\s+([^\n;]+)(?:;[^\n]*)?\s*$/im;

export type AgentOwner = "core" | "plugin" | "user";

export interface AgentFileOwnership {
  owner: AgentOwner;
  managedBy: string | null;
  editable: boolean;
}

export class AgentFileError extends Error {
  readonly code: string;
  readonly details: string[];

  constructor(code: string, message: string, details: string[] = []) {
    super(message);
    this.name = "AgentFileError";
    this.code = code;
    this.details = details;
  }
}

export interface AgentFileSummary {
  name: string;
  title: string | null;
  description: string | null;
  model: string | null;
  size: number;
  updatedAt: number;
  backups: number;
  owner: AgentOwner;
  managedBy: string | null;
  editable: boolean;
}

export interface AgentFile extends AgentFileSummary {
  content: string;
}

export interface AgentFileAdapterOptions {
  /** Override for tests. Defaults to `<openCodeConfigDir>/agents`. */
  root?: string;
  /** Explicit OpenCode profile root (`opencode.config_dir`). */
  configDir?: string | null;
  env?: NodeJS.ProcessEnv;
}

/**
 * Manages Markdown agent files in OpenCode's global agent directory.
 *
 * Only flat `*.md` files are exposed. Arbitrary paths, hidden files, and
 * non-Markdown files are rejected before any filesystem access.
 */
export class AgentFileAdapter {
  readonly #root: string;

  constructor(options: AgentFileAdapterOptions = {}) {
    const configDir = resolveOpenCodeConfigDir({
      ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    this.#root = options.root ?? join(configDir, "agents");
  }

  get root(): string {
    return this.#root;
  }

  async list(): Promise<AgentFileSummary[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.#root, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return [];
      throw new AgentFileError("read_failed", describe(error));
    }
    const prompts: AgentFileSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !FILE_PATTERN.test(entry.name)) continue;
      const summary = await this.#summary(entry.name).catch(() => null);
      if (summary !== null) prompts.push(summary);
    }
    return prompts.sort((left, right) => left.name.localeCompare(right.name));
  }

  async read(name: string): Promise<AgentFile> {
    const safeName = this.#validateName(name);
    const path = join(this.#root, safeName);
    let content: string;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      [content, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    } catch (error) {
      if (isMissing(error)) throw new AgentFileError("prompt_not_found", "Prompt 不存在。");
      throw new AgentFileError("read_failed", describe(error));
    }
    const meta = parseFrontmatter(content);
    const ownership = agentFileOwnership(safeName, content);
    return {
      name: safeName,
      content,
      size: info.size,
      updatedAt: info.mtimeMs,
      backups: await this.#backupNames(safeName).then((files) => files.length),
      ...meta,
      ...ownership,
    };
  }

  async write(
    name: string,
    content: string,
    options: { override?: boolean } = {},
  ): Promise<AgentFile> {
    const safeName = this.#validateName(name);
    if (Buffer.byteLength(content, "utf8") > MAX_PROMPT_BYTES) {
      throw new AgentFileError("prompt_too_large", "Prompt 不能超过 512 KiB。");
    }
    await mkdir(this.#root, { recursive: true, mode: 0o700 });
    const path = join(this.#root, safeName);
    let existing: string | null;
    try {
      existing = await readFile(path, "utf8");
    } catch (error) {
      if (!isMissing(error)) throw new AgentFileError("read_failed", describe(error));
      existing = null;
    }
    const ownership = existing === null ? null : agentFileOwnership(safeName, existing);
    if (ownership?.owner === "plugin" && options.override !== true) {
      throw new AgentFileError(
        "prompt_managed",
        `此 agent prompt 由 ${ownership.managedBy ?? "插件"} 管理；请使用高级覆盖后再保存。`,
      );
    }
    if (existing !== null) backupFile(path);
    await atomicWrite(path, content);
    return this.read(safeName);
  }

  /** Set or remove the `model:` frontmatter field without touching the body. */
  async setModel(
    name: string,
    model: string | null,
    options: { override?: boolean } = {},
  ): Promise<AgentFile> {
    const existing = await this.read(name);
    const next = applyAgentModel(existing.content, model);
    if (next === existing.content) return existing;
    return this.write(name, next, options);
  }

  async backups(name: string): Promise<Array<{ name: string; size: number; updatedAt: number }>> {
    const safeName = this.#validateName(name);
    const files = await this.#backupNames(safeName);
    const result: Array<{ name: string; size: number; updatedAt: number }> = [];
    for (const file of files) {
      const info = await stat(join(this.#root, file)).catch(() => null);
      if (info !== null) result.push({ name: file, size: info.size, updatedAt: info.mtimeMs });
    }
    return result.sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async readBackup(name: string, backup: string): Promise<string> {
    const safeName = this.#validateName(name);
    const safeBackup = this.#validateBackup(safeName, backup);
    try {
      return await readFile(join(this.#root, safeBackup), "utf8");
    } catch (error) {
      if (isMissing(error)) throw new AgentFileError("backup_not_found", "备份不存在。");
      throw new AgentFileError("read_failed", describe(error));
    }
  }

  async restoreBackup(
    name: string,
    backup: string,
    options: { override?: boolean } = {},
  ): Promise<AgentFile> {
    const content = await this.readBackup(name, backup);
    return this.write(name, content, options);
  }

  /**
   * Back up and remove an agent file. Plugin-managed files require an explicit
   * override, mirroring write/setModel ownership protection.
   */
  async delete(
    name: string,
    options: { override?: boolean } = {},
  ): Promise<{ name: string; backup: string | null }> {
    const safeName = this.#validateName(name);
    const file = await this.read(safeName);
    if (file.owner === "plugin" && options.override !== true) {
      throw new AgentFileError(
        "prompt_managed",
        `此 agent prompt 由 ${file.managedBy ?? "插件"} 管理；请使用高级覆盖后再删除。`,
      );
    }
    const path = join(this.#root, safeName);
    try {
      const backup = backupFile(path);
      await unlink(path);
      return { name: safeName, backup };
    } catch (error) {
      throw new AgentFileError("delete_failed", describe(error));
    }
  }

  async #summary(name: string): Promise<AgentFileSummary> {
    const file = await this.read(name);
    return {
      name: file.name,
      title: file.title,
      description: file.description,
      model: file.model,
      size: file.size,
      updatedAt: file.updatedAt,
      backups: file.backups,
      owner: file.owner,
      managedBy: file.managedBy,
      editable: file.editable,
    };
  }

  async #backupNames(name: string): Promise<string[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.#root, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return [];
      throw new AgentFileError("read_failed", describe(error));
    }
    const prefix = `${name}.bak.`;
    return entries
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
      .map((entry) => entry.name)
      .sort()
      .reverse();
  }

  #validateName(value: string): string {
    const name = basename(value);
    if (name !== value || !FILE_PATTERN.test(name)) {
      throw new AgentFileError("invalid_prompt_name", "Prompt 文件名不合法。");
    }
    return name;
  }

  #validateBackup(name: string, backup: string): string {
    const safe = basename(backup);
    if (safe !== backup || !safe.startsWith(`${name}.bak.`)) {
      throw new AgentFileError("invalid_backup_name", "备份文件名不合法。");
    }
    return safe;
  }
}

export function agentFileOwnership(name: string, content: string): AgentFileOwnership {
  const marker = MANAGED_MARKER.exec(content);
  if (marker?.[1] !== undefined) {
    const managedBy = marker[1].trim();
    const owner: AgentOwner = managedBy.startsWith(CORE_OWNER) ? "core" : "plugin";
    return { owner, managedBy, editable: owner !== "plugin" };
  }
  if (name === "qq-code.md") {
    return { owner: "core", managedBy: CORE_OWNER, editable: true };
  }
  return { owner: "user", managedBy: null, editable: true };
}

function parseFrontmatter(content: string): {
  title: string | null;
  description: string | null;
  model: string | null;
} {
  if (!content.startsWith("---")) return { title: null, description: null, model: null };
  const end = content.indexOf("\n---", 3);
  if (end < 0) return { title: null, description: null, model: null };
  const block = content.slice(3, end);
  const title = /^title:\s*(.+)$/m.exec(block)?.[1]?.trim() ?? null;
  const description = /^description:\s*(.+)$/m.exec(block)?.[1]?.trim() ?? null;
  const model = /^model:\s*(.+)$/m.exec(block)?.[1]?.trim() ?? null;
  return {
    title: stripQuotes(title),
    description: stripQuotes(description),
    model: stripQuotes(model),
  };
}

/**
 * Set or clear `model:` in the YAML frontmatter. The implementation is
 * line-based on purpose: it preserves comments (`# managed by ...`) and the
 * rest of the Markdown body instead of re-serializing YAML.
 */
export function applyAgentModel(content: string, model: string | null): string {
  const normalized = model?.trim().length ? model.trim() : null;
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(content);
  if (frontmatter === null) {
    if (normalized === null) return content;
    return `---\nmodel: ${normalized}\n---\n\n${content}`;
  }

  const block = frontmatter[1] ?? "";
  const rest = content.slice(frontmatter[0].length);
  const lines = block.split(/\r?\n/).filter((line) => !/^\s*model\s*:/.test(line));
  if (normalized !== null) {
    const descriptionIndex = lines.findIndex((line) => /^\s*description\s*:/.test(line));
    const titleIndex = lines.findIndex((line) => /^\s*title\s*:/.test(line));
    const insertAt =
      descriptionIndex >= 0
        ? descriptionIndex + 1
        : titleIndex >= 0
          ? titleIndex + 1
          : lines.length;
    lines.splice(insertAt, 0, `model: ${normalized}`);
  }
  const nextBlock = lines.join("\n");
  return `---${nextBlock.length > 0 ? `\n${nextBlock}\n` : "\n"}---${frontmatter[2] ?? "\n"}${rest}`;
}

function stripQuotes(value: string | null): string | null {
  if (value === null) return null;
  return value.replace(/^["']|["']$/g, "");
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o644 });
    await rename(temporary, path);
    await chmod(path, 0o644).catch(() => undefined);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw new AgentFileError("write_failed", describe(error));
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ENOENT"
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
