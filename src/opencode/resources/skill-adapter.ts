import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { backupFile } from "../../util/files.js";
import { isRecord, type OpenCodeConfigFileStore } from "./config-file.js";
import { OpenCodeResourceError } from "./errors.js";
import {
  MAX_SKILLS,
  parseSkillDocument,
  parseSkillSources,
  validateSkillContent,
  validateSkillId,
} from "./skill-schema.js";

export interface OpenCodeSkillInfo {
  id: string;
  name: string;
  description: string;
  path: string;
  relativePath: string;
  updatedAt: number;
  size: number;
  enabled: boolean;
  valid: boolean;
  error: string | null;
  content: string;
}

/**
 * Manages OpenCode's skills directory (`skills/<id>/SKILL.md` and flat
 * `<id>.md`) plus the `skills[]` source list in `opencode.json(c)`.
 */
export class OpenCodeSkillAdapter {
  readonly #configDir: string;
  readonly #managedDir: string;
  readonly #configFile: OpenCodeConfigFileStore;

  constructor(configDir: string, configFile: OpenCodeConfigFileStore) {
    this.#configDir = configDir;
    this.#managedDir = join(configDir, "skills");
    this.#configFile = configFile;
  }

  get managedDir(): string {
    return this.#managedDir;
  }

  readSources(json: Record<string, unknown>): string[] {
    const value = json.skills;
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new OpenCodeResourceError(
        "opencode_config_invalid",
        "OpenCode 配置 skills 必须是字符串数组。",
      );
    }
    return [...value];
  }

  async saveSources(sources: unknown, expectedHash?: string): Promise<{ backup: string | null }> {
    const normalized = parseSkillSources(sources);
    const loaded = await this.#configFile.load();
    this.#configFile.assertHash(loaded, expectedHash);
    const updated = this.#configFile.applyEdit(loaded, ["skills"], normalized);
    return this.#configFile.write(loaded, updated.text);
  }

  async create(
    id: string,
    content: string,
    options: { overwrite?: boolean } = {},
  ): Promise<{ backup: string | null }> {
    validateSkillId(id);
    validateSkillContent(content);
    const existing = await this.#existingSkillFile(id);
    if (existing !== null && options.overwrite !== true) {
      throw new OpenCodeResourceError("skill_exists", `技能已存在：${id}`);
    }
    const target = existing ?? this.#skillPath(id);
    const backup = existing !== null ? backupFile(existing) : null;
    await atomicWrite(target, content);
    return { backup };
  }

  async update(id: string, content: string): Promise<{ backup: string | null }> {
    validateSkillId(id);
    validateSkillContent(content);
    const target = await this.#existingSkillFile(id);
    if (target === null) {
      throw new OpenCodeResourceError("skill_not_found", `技能不存在：${id}`);
    }
    const backup = backupFile(target);
    await atomicWrite(target, content);
    return { backup };
  }

  async setEnabled(id: string, enabled: boolean): Promise<{ backup: string | null }> {
    validateSkillId(id);
    const target = await this.#existingSkillFile(id);
    if (target === null) {
      throw new OpenCodeResourceError("skill_not_found", `技能不存在：${id}`);
    }
    const content = await readFile(target, "utf8").catch(() => null);
    if (content === null) {
      throw new OpenCodeResourceError("skill_not_found", `技能不存在：${id}`);
    }
    const parsed = parseSkillDocument(content);
    const data = { ...parsed.data };
    if (enabled) {
      delete data["disable-model-invocation"];
      if (isRecord(data.metadata)) {
        const metadata = { ...data.metadata };
        delete metadata["opencode/autoinvoke"];
        if (Object.keys(metadata).length > 0) data.metadata = metadata;
        else delete data.metadata;
      }
    } else {
      data["disable-model-invocation"] = true;
    }
    const frontmatter = stringifyYaml(data).trimEnd();
    const updated = `---\n${frontmatter}\n---\n${parsed.body}`;
    const backup = backupFile(target);
    await atomicWrite(target, updated);
    return { backup };
  }

  async delete(id: string): Promise<{ backup: string | null }> {
    validateSkillId(id);
    const dir = join(this.#configDir, "skills", id);
    const flat = join(this.#configDir, "skills", `${id}.md`);
    if (await dirExists(dir)) {
      const backup = await this.#backupSkillDirectory(id, dir);
      try {
        await rm(dir, { recursive: true, force: true });
      } catch (error) {
        throw new OpenCodeResourceError(
          "opencode_resource_write_failed",
          `删除技能失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return { backup };
    }
    if (await fileExists(flat)) {
      const backup = backupFile(flat);
      await unlink(flat);
      return { backup };
    }
    throw new OpenCodeResourceError("skill_not_found", `技能不存在：${id}`);
  }

  async #backupSkillDirectory(id: string, source: string): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupRoot = join(this.#configDir, ".backups", "skills");
    const backup = join(backupRoot, `${id}.bak.${stamp}`);
    try {
      await mkdir(backupRoot, { recursive: true, mode: 0o700 });
      await cp(source, backup, { recursive: true, errorOnExist: true, force: false });
    } catch (error) {
      throw new OpenCodeResourceError(
        "opencode_resource_write_failed",
        `备份技能目录失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return backup;
  }

  async listInstalled(): Promise<OpenCodeSkillInfo[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.#managedDir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return [];
      throw new OpenCodeResourceError(
        "skills_read_failed",
        `读取技能目录失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const skills: OpenCodeSkillInfo[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || skills.length >= MAX_SKILLS) continue;
      let path: string | null = null;
      let id = "";
      if (entry.isFile() && entry.name.endsWith(".md")) {
        id = entry.name.slice(0, -3);
        path = join(this.#managedDir, entry.name);
      } else if (entry.isDirectory()) {
        const candidate = join(this.#managedDir, entry.name, "SKILL.md");
        if (await fileExists(candidate)) {
          id = entry.name;
          path = candidate;
        }
      }
      if (path === null) continue;
      const info = await this.#readSkillInfo(id, path);
      if (info !== null) skills.push(info);
    }
    return skills.sort((left, right) => left.id.localeCompare(right.id));
  }

  #skillPath(id: string): string {
    return join(this.#managedDir, id, "SKILL.md");
  }

  async #existingSkillFile(id: string): Promise<string | null> {
    const dirSkill = this.#skillPath(id);
    if (await fileExists(dirSkill)) return dirSkill;
    const flat = join(this.#managedDir, `${id}.md`);
    if (await fileExists(flat)) return flat;
    return null;
  }

  async #readSkillInfo(id: string, path: string): Promise<OpenCodeSkillInfo | null> {
    try {
      const [content, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
      const parsed = parseSkillDocument(content);
      const name =
        typeof parsed.data.name === "string" && parsed.data.name.trim().length > 0
          ? parsed.data.name.trim()
          : id;
      const description =
        typeof parsed.data.description === "string" ? parsed.data.description.trim() : "";
      const disabled =
        parsed.data["disable-model-invocation"] === true ||
        (isRecord(parsed.data.metadata) && parsed.data.metadata["opencode/autoinvoke"] === false);
      return {
        id,
        name,
        description,
        path,
        relativePath: path.slice(this.#managedDir.length + 1),
        updatedAt: info.mtimeMs,
        size: info.size,
        enabled: !disabled,
        valid: true,
        error: null,
        content,
      };
    } catch (error) {
      try {
        const [content, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
        return {
          id,
          name: id,
          description: "",
          path,
          relativePath: path.slice(this.#managedDir.length + 1),
          updatedAt: info.mtimeMs,
          size: info.size,
          enabled: true,
          valid: false,
          error: error instanceof Error ? error.message : String(error),
          content,
        };
      } catch {
        return null;
      }
    }
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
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

async function atomicWrite(path: string, content: string, mode = 0o644): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode });
    await rename(temporary, path);
    await chmod(path, mode).catch(() => undefined);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw new OpenCodeResourceError(
      "opencode_resource_write_failed",
      `写入失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
