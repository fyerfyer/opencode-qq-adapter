import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PluginInstallError } from "./types.js";

export function toInstallError(error: unknown): PluginInstallError {
  if (error instanceof PluginInstallError) return error;
  if (isConfigMutationError(error)) {
    return new PluginInstallError(error.status, "install_failed", error.message, error.details);
  }
  return new PluginInstallError(500, "install_failed", errorMessage(error));
}

function isConfigMutationError(
  error: unknown,
): error is Error & { status: 400 | 404 | 409 | 500; details: string[] } {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (status !== 400 && status !== 404 && status !== 409 && status !== 500) return false;
  const details = (error as { details?: unknown }).details;
  return details === undefined || Array.isArray(details);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function pathExists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

export async function pathsMatch(left: string, right: string): Promise<boolean> {
  if (resolve(left) === resolve(right)) return true;
  const [leftReal, rightReal] = await Promise.all([
    realpath(left).catch(() => null),
    realpath(right).catch(() => null),
  ]);
  return leftReal !== null && rightReal !== null && leftReal === rightReal;
}

export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}
