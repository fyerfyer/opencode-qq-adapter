import type { Dirent } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import { pathExists } from "./helpers.js";
import { PLUGIN_ARCHIVE_LIMITS, type PluginManagerLogger } from "./types.js";

/** Managed plugin backups: create, list, prune and restore rollback snapshots. */
export class PluginBackupStore {
  readonly #root: string;
  readonly #managedPath: (id: string) => string;
  readonly #now: () => number;
  readonly #logger: PluginManagerLogger;

  constructor(options: {
    root: string;
    managedPath: (id: string) => string;
    now: () => number;
    logger: PluginManagerLogger;
  }) {
    this.#root = options.root;
    this.#managedPath = options.managedPath;
    this.#now = options.now;
    this.#logger = options.logger;
  }

  async create(id: string, version: string): Promise<string> {
    const backupRoot = join(this.#root, id);
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const existing = await this.list(id);
    const newest = existing[0];
    const timestamp = Math.max(
      this.#now(),
      newest === undefined ? 0 : backupTimestamp(newest.name) + 1,
    );
    const base = `${timestamp}-${sanitizeBackupPart(version)}`;
    let candidate = join(backupRoot, base);
    let suffix = 2;
    while ((await pathExists(candidate)) === true) {
      candidate = join(backupRoot, `${base}-${suffix}`);
      suffix += 1;
    }
    await rename(this.#managedPath(id), candidate);
    await this.prune(id);
    return candidate;
  }

  async restore(target: string, backup: string | null): Promise<void> {
    if (backup === null) return;
    await rename(backup, target).catch((error) => {
      this.#logger.error(
        { err: error, pluginId: target.split(sep).at(-1) ?? null },
        "Failed to restore the previous managed plugin",
      );
    });
  }

  async prune(id: string): Promise<void> {
    const backups = await this.list(id);
    for (const backup of backups.slice(PLUGIN_ARCHIVE_LIMITS.maxBackups)) {
      await rm(backup.path, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async list(id: string): Promise<Array<{ name: string; path: string }>> {
    const root = join(this.#root, id);
    let entries: Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, path: join(root, entry.name) }))
      .sort(
        (left, right) =>
          backupTimestamp(right.name) - backupTimestamp(left.name) ||
          right.name.localeCompare(left.name),
      );
  }

  async removeAll(id: string): Promise<void> {
    await rm(join(this.#root, id), { recursive: true, force: true });
  }
}

function sanitizeBackupPart(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64);
  return sanitized.length === 0 ? "unknown" : sanitized;
}

function backupTimestamp(name: string): number {
  const prefix = name.split("-")[0] ?? "";
  const value = Number(prefix);
  return Number.isFinite(value) ? value : 0;
}
