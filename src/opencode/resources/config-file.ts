import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { applyEdits, modify, type ParseError, parse as parseJsonc } from "jsonc-parser";
import { backupFile } from "../../util/files.js";
import { OpenCodeResourceError } from "./errors.js";

const FORMATTING = { insertSpaces: true, tabSize: 2, eol: "\n" } as const;

export interface OpenCodeConfigFileSnapshot {
  configFile: string;
  exists: boolean;
  text: string;
  json: Record<string, unknown>;
  hash: string;
}

/**
 * Loads and edits OpenCode's `opencode.json(c)` while preserving JSONC
 * comments, formatting, backups and optimistic-lock hashes.
 */
export class OpenCodeConfigFileStore {
  readonly #configDir: string;

  constructor(configDir: string) {
    this.#configDir = configDir;
  }

  async load(): Promise<OpenCodeConfigFileSnapshot> {
    const jsoncFile = join(this.#configDir, "opencode.jsonc");
    const jsonFile = join(this.#configDir, "opencode.json");
    let configFile = jsonFile;
    let exists = await fileExists(jsonFile);
    if (await fileExists(jsoncFile)) {
      configFile = jsoncFile;
      exists = true;
    }

    const text = exists ? await readFile(configFile, "utf8") : "";
    const hash = sha256(text);
    if (text.trim().length === 0) {
      return { configFile, exists, text, json: {}, hash };
    }
    const errors: ParseError[] = [];
    const parsed = parseJsonc(text, errors, {
      allowTrailingComma: true,
      disallowComments: false,
      allowEmptyContent: true,
    }) as unknown;
    if (errors.length > 0) {
      throw new OpenCodeResourceError(
        "opencode_config_invalid",
        "OpenCode 配置文件不是合法 JSON/JSONC。",
        errors.map(
          (error) => `offset ${error.offset}: parse error ${error.error} (length ${error.length})`,
        ),
      );
    }
    if (parsed === undefined || parsed === null) {
      return { configFile, exists, text, json: {}, hash };
    }
    if (!isRecord(parsed)) {
      throw new OpenCodeResourceError("opencode_config_invalid", "OpenCode 配置根节点必须是对象。");
    }
    return { configFile, exists, text, json: parsed, hash };
  }

  applyEdit(
    loaded: OpenCodeConfigFileSnapshot,
    path: string[],
    value: unknown,
  ): { json: Record<string, unknown>; text: string } {
    const base =
      loaded.text.trim().length > 0
        ? loaded.text
        : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n';
    const edits = modify(base, path, value, { formattingOptions: FORMATTING });
    const text = applyEdits(base, edits);
    const errors: ParseError[] = [];
    const parsed = parseJsonc(text, errors, {
      allowTrailingComma: true,
      disallowComments: false,
      allowEmptyContent: true,
    }) as unknown;
    if (errors.length > 0 || !isRecord(parsed)) {
      throw new OpenCodeResourceError(
        "opencode_config_write_invalid",
        "生成的 OpenCode 配置不合法。",
      );
    }
    return { json: parsed, text };
  }

  assertHash(loaded: OpenCodeConfigFileSnapshot, expectedHash: string | undefined): void {
    if (expectedHash !== undefined && expectedHash !== loaded.hash) {
      throw new OpenCodeResourceError(
        "config_conflict",
        "OpenCode 配置已被其他进程修改，请刷新后重试。",
      );
    }
  }

  async write(
    loaded: OpenCodeConfigFileSnapshot,
    nextText: string,
  ): Promise<{ backup: string | null }> {
    const backup = loaded.exists ? backupFile(loaded.configFile) : null;
    await atomicWrite(loaded.configFile, nextText, 0o600);
    return { backup: backup ?? null };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isMissing(error)) return false;
    throw new OpenCodeResourceError(
      "opencode_config_read_failed",
      `读取 OpenCode 配置文件失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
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
