import { z } from "zod";
import { isRecord } from "./config-file.js";
import { OpenCodeResourceError } from "./errors.js";

const MCP_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const timeoutSchema = z.union([
  z.number().int().positive(),
  z.record(z.string(), z.number().int().positive()),
]);
const protocolSchema = z.enum(["auto", "legacy", "2026-07-28"]);

const mcpLocalSchema = z
  .object({
    type: z.literal("local"),
    command: z.array(z.string().min(1)).min(1),
    cwd: z.string().min(1).optional(),
    environment: z.record(z.string(), z.string()).optional(),
    disabled: z.boolean().optional(),
    codemode: z.boolean().optional(),
    timeout: timeoutSchema.optional(),
    protocol: protocolSchema.optional(),
    pool: z.boolean().optional(),
  })
  .passthrough();

const mcpRemoteSchema = z
  .object({
    type: z.literal("remote"),
    url: z
      .string()
      .url()
      .refine((value) => value.startsWith("http://") || value.startsWith("https://"), {
        message: "url must use http:// or https://",
      }),
    headers: z.record(z.string(), z.string()).optional(),
    oauth: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
    disabled: z.boolean().optional(),
    codemode: z.boolean().optional(),
    timeout: timeoutSchema.optional(),
    protocol: protocolSchema.optional(),
    pool: z.boolean().optional(),
  })
  .passthrough();

const mcpServerSchema = z.union([mcpLocalSchema, mcpRemoteSchema]);
const mcpServersSchema = z.record(z.string(), mcpServerSchema);

export function validateMcpName(name: string): void {
  if (!MCP_NAME_PATTERN.test(name)) {
    throw new OpenCodeResourceError(
      "invalid_mcp_name",
      "MCP 名称只能包含字母、数字、点、下划线和短横线（1–64 字符）。",
    );
  }
}

export function parseMcpServer(config: unknown): Record<string, unknown> {
  const parsed = mcpServerSchema.safeParse(config);
  if (!parsed.success) {
    throw validationError("MCP 配置不合法", parsed.error);
  }
  validateSecretsInServer(parsed.data as Record<string, unknown>);
  return parsed.data as Record<string, unknown>;
}

export function parseMcpServerMap(servers: unknown): Record<string, Record<string, unknown>> {
  const parsed = mcpServersSchema.safeParse(servers);
  if (!parsed.success) {
    throw validationError("MCP 配置不合法", parsed.error);
  }
  return parsed.data as Record<string, Record<string, unknown>>;
}

export function validateSecretsInServers(servers: Record<string, Record<string, unknown>>): void {
  for (const [name, server] of Object.entries(servers)) {
    try {
      validateSecretsInServer(server);
    } catch (error) {
      if (error instanceof OpenCodeResourceError) {
        throw new OpenCodeResourceError(
          error.code,
          `mcp.servers.${name}: ${error.message}`,
          error.details,
        );
      }
      throw error;
    }
  }
}

function validateSecretsInServer(server: Record<string, unknown>): void {
  const secretKeyPattern = /secret|token|key|password|passwd|credential|auth/i;
  const rawSecretPattern = /\b(sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})/;
  const env = server.environment;
  if (isRecord(env)) {
    for (const [name, value] of Object.entries(env)) {
      if (typeof value !== "string") continue;
      if (secretKeyPattern.test(name) && !value.includes("{env:")) {
        throw new OpenCodeResourceError(
          "mcp_secret_not_env",
          `环境变量 ${name} 疑似密钥，请使用 {env:VAR} 引用而不是明文写入配置。`,
        );
      }
      if (rawSecretPattern.test(value)) {
        throw new OpenCodeResourceError(
          "mcp_secret_not_env",
          `环境变量 ${name} 含疑似明文密钥，请使用 {env:VAR}。`,
        );
      }
    }
  }
  const headers = server.headers;
  if (isRecord(headers)) {
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== "string") continue;
      if (secretKeyPattern.test(name) && !value.includes("{env:")) {
        throw new OpenCodeResourceError(
          "mcp_secret_not_env",
          `请求头 ${name} 疑似密钥，请使用 {env:VAR} 引用而不是明文写入配置。`,
        );
      }
      if (rawSecretPattern.test(value)) {
        throw new OpenCodeResourceError(
          "mcp_secret_not_env",
          `请求头 ${name} 含疑似明文密钥，请使用 {env:VAR}。`,
        );
      }
    }
  }
}

function validationError(message: string, error: z.ZodError): OpenCodeResourceError {
  return new OpenCodeResourceError(
    "invalid_request",
    message,
    error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
  );
}
