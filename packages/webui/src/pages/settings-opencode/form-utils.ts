export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseJsonObject(text: string, label: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`${label} 不是合法 JSON。`);
  }
  if (!isRecord(parsed)) throw new Error(`${label} 必须是 JSON 对象。`);
  return parsed;
}

export function parseStringRecord(text: string, label: string): Record<string, string> | undefined {
  const parsed = parseJsonObject(text, label);
  if (parsed === undefined) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") throw new Error(`${label}.${key} 必须是字符串。`);
    result[key] = value;
  }
  return result;
}

export function parseCommand(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("command 不能为空。");
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("command 不是合法 JSON 数组。");
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some((part) => typeof part !== "string" || part.length === 0)
    ) {
      throw new Error("command 必须是非空字符串数组。");
    }
    return parsed as string[];
  }
  const parts = trimmed.includes("\n")
    ? trimmed
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    : trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0) throw new Error("command 不能为空。");
  return parts;
}

export function parseTimeout(text: string): number | Record<string, number> | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("timeout 不是合法 JSON。");
    }
    if (!isRecord(parsed)) throw new Error("timeout 必须是整数或 JSON 对象。");
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new Error(`timeout.${key} 必须是正整数毫秒。`);
      }
      result[key] = value;
    }
    return result;
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("timeout 必须是正整数毫秒或 JSON 对象。");
  }
  return value;
}

export function buildMcpConfig(input: {
  existing: Record<string, unknown>;
  type: "local" | "remote";
  commandText: string;
  cwd: string;
  environmentText: string;
  url: string;
  headersText: string;
  oauthMode: "off" | "on" | "json";
  oauthText: string;
  disabled: boolean;
  codemode: boolean;
  timeoutText: string;
  protocol: string;
  pool: boolean;
}): Record<string, unknown> {
  const config: Record<string, unknown> = { ...input.existing, type: input.type };
  if (input.type === "local") {
    config.command = parseCommand(input.commandText);
    if (input.cwd.trim().length > 0) config.cwd = input.cwd.trim();
    else delete config.cwd;
    const environment = parseStringRecord(input.environmentText, "environment");
    if (environment !== undefined) config.environment = environment;
    else delete config.environment;
    delete config.url;
    delete config.headers;
    delete config.oauth;
  } else {
    const targetUrl = input.url.trim();
    if (!/^https?:\/\//.test(targetUrl)) {
      throw new Error("URL 必须以 http:// 或 https:// 开头。");
    }
    config.url = targetUrl;
    const headers = parseStringRecord(input.headersText, "headers");
    if (headers !== undefined) config.headers = headers;
    else delete config.headers;
    if (input.oauthMode === "on") config.oauth = true;
    else if (input.oauthMode === "json") {
      const oauth = parseJsonObject(input.oauthText, "OAuth");
      if (oauth === undefined) throw new Error("OAuth JSON 不能为空。");
      config.oauth = oauth;
    } else delete config.oauth;
    delete config.command;
    delete config.cwd;
    delete config.environment;
  }
  if (input.disabled) config.disabled = true;
  else delete config.disabled;
  if (input.codemode) config.codemode = true;
  else delete config.codemode;
  if (input.pool) config.pool = true;
  else delete config.pool;
  const timeout = parseTimeout(input.timeoutText);
  if (timeout !== undefined) config.timeout = timeout;
  else delete config.timeout;
  if (input.protocol !== "default") config.protocol = input.protocol;
  else delete config.protocol;
  return config;
}

export function skillTemplate(id: string): string {
  return `---
name: ${id}
description: Describe when this skill should be used
---

# ${id}

Add instructions for the model here.
`;
}
