import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isRecord } from "./helpers.js";
import { isPathInside } from "./path.js";
import { PLUGIN_ARCHIVE_LIMITS, PluginInstallError } from "./types.js";

const META_FILE = "meta.json";
const TRASH_TTL_MS = 24 * 60 * 60 * 1000;

export interface StagingMeta {
  filename: string;
  bytes: number;
  sha256: string;
  uploadedAt: number;
  packageRoot: string;
}

/** Staging upload directories, metadata and stale cleanup. */
export class UploadStagingStore {
  readonly #root: string;
  readonly #now: () => number;

  constructor(options: { root: string; now: () => number }) {
    this.#root = options.root;
    this.#now = options.now;
  }

  pathFor(uploadId: string): string {
    return join(this.#root, uploadId);
  }

  async createDir(uploadId: string): Promise<string> {
    const staging = this.pathFor(uploadId);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    return staging;
  }

  async writeMeta(staging: string, meta: StagingMeta): Promise<void> {
    await writeFile(join(staging, META_FILE), JSON.stringify(meta), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  async readMeta(staging: string): Promise<StagingMeta> {
    const meta = await this.tryReadMeta(staging);
    if (meta === null) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw new PluginInstallError(404, "upload_not_found", "Uploaded package was not found.");
    }
    return meta;
  }

  async tryReadMeta(staging: string): Promise<StagingMeta | null> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(staging, META_FILE), "utf8"));
    } catch {
      return null;
    }
    if (!isRecord(raw)) return null;
    if (
      typeof raw.filename !== "string" ||
      typeof raw.bytes !== "number" ||
      !Number.isFinite(raw.bytes) ||
      typeof raw.sha256 !== "string" ||
      typeof raw.uploadedAt !== "number" ||
      !Number.isFinite(raw.uploadedAt) ||
      typeof raw.packageRoot !== "string"
    ) {
      return null;
    }
    return {
      filename: raw.filename,
      bytes: raw.bytes,
      sha256: raw.sha256,
      uploadedAt: raw.uploadedAt,
      packageRoot: raw.packageRoot,
    };
  }

  packageRoot(staging: string, meta: StagingMeta): string {
    const root = resolve(staging, meta.packageRoot);
    if (!isPathInside(staging, root, { allowRoot: false })) {
      throw new PluginInstallError(
        400,
        "package_invalid",
        "Uploaded package root escapes its staging directory.",
      );
    }
    return root;
  }

  async cleanupStale(trashRoot: string): Promise<void> {
    const now = this.#now();
    let stagingEntries: Dirent[];
    try {
      stagingEntries = await readdir(this.#root, { withFileTypes: true });
    } catch {
      stagingEntries = [];
    }
    for (const entry of stagingEntries) {
      const path = join(this.#root, entry.name);
      if (!entry.isDirectory()) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      const meta = await this.tryReadMeta(path);
      if (meta === null || now - meta.uploadedAt > PLUGIN_ARCHIVE_LIMITS.stagingTtlMs) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    let trashEntries: Dirent[];
    try {
      trashEntries = await readdir(trashRoot, { withFileTypes: true });
    } catch {
      trashEntries = [];
    }
    for (const entry of trashEntries) {
      const path = join(trashRoot, entry.name);
      const info = await stat(path).catch(() => null);
      if (info === null || now - info.mtimeMs > TRASH_TTL_MS) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}
