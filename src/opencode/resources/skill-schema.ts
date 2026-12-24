import { parseDocument } from "yaml";
import { z } from "zod";
import { isRecord } from "./config-file.js";
import { OpenCodeResourceError } from "./errors.js";

export const MAX_SKILL_BYTES = 256 * 1024;
export const MAX_SKILLS = 500;
const SKILL_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const skillSourcesSchema = z.array(z.string().min(1).max(2000)).max(64);

export function parseSkillSources(sources: unknown): string[] {
  const parsed = skillSourcesSchema.safeParse(sources);
  if (!parsed.success) {
    throw validationError("skills 数组不合法", parsed.error);
  }
  return parsed.data.map(validateSkillSource);
}

function validateSkillSource(source: string): string {
  const value = source.trim();
  if (value.length === 0 || value.length > 2000) {
    throw new OpenCodeResourceError("invalid_skill_source", "技能源不能为空且不能超过 2000 字符。");
  }
  if (/[\0\r\n]/.test(value)) {
    throw new OpenCodeResourceError("invalid_skill_source", "技能源包含非法字符。");
  }
  if (value.startsWith("http://") || value.startsWith("https://")) {
    try {
      new URL(value);
    } catch {
      throw new OpenCodeResourceError("invalid_skill_source", `无效的技能目录 URL：${value}`);
    }
    return value;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) {
    throw new OpenCodeResourceError("invalid_skill_source", "技能源只支持本地目录或 http(s) URL。");
  }
  return value;
}

export function validateSkillId(id: string): void {
  if (!SKILL_ID_PATTERN.test(id) || id.length > 64) {
    throw new OpenCodeResourceError(
      "invalid_skill_id",
      "技能 ID 必须是 1–64 位小写字母/数字/短横线（例如 git-release）。",
    );
  }
}

export function validateSkillContent(content: string): void {
  if (Buffer.byteLength(content, "utf8") > MAX_SKILL_BYTES) {
    throw new OpenCodeResourceError("skill_too_large", "SKILL.md 超过 256 KiB 限制。");
  }
  parseSkillDocument(content);
}

export function parseSkillDocument(content: string): {
  data: Record<string, unknown>;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (match === null) {
    throw new OpenCodeResourceError(
      "skill_invalid",
      "SKILL.md 必须以 YAML frontmatter 开头（---\\n...\\n---）。",
    );
  }
  const frontmatter = match[1] ?? "";
  const document = parseDocument(frontmatter);
  if (document.errors.length > 0) {
    throw new OpenCodeResourceError(
      "skill_invalid",
      "SKILL.md frontmatter 不是合法 YAML。",
      document.errors.map((error) => error.message),
    );
  }
  const parsed = document.toJS() as unknown;
  if (parsed === null || parsed === undefined) {
    throw new OpenCodeResourceError("skill_invalid", "SKILL.md frontmatter 不能为空。");
  }
  if (!isRecord(parsed)) {
    throw new OpenCodeResourceError("skill_invalid", "SKILL.md frontmatter 必须是 YAML 对象。");
  }
  const description = parsed.description;
  if (typeof description !== "string" || description.trim().length === 0) {
    throw new OpenCodeResourceError(
      "skill_invalid",
      "SKILL.md frontmatter 需要非空的 description。",
    );
  }
  return { data: parsed, body: content.slice(match[0].length) };
}

function validationError(message: string, error: z.ZodError): OpenCodeResourceError {
  return new OpenCodeResourceError(
    "invalid_request",
    message,
    error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
  );
}
