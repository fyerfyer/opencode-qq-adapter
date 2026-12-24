import { readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PLUGIN_API_VERSION } from "@opencode-qq/plugin-sdk";
import { PluginBackupStore } from "../backup-store.js";
import { PluginConfigTransactions } from "../config-transactions.js";
import { PLUGIN_ID_PATTERN } from "../constants.js";
import { errorMessage, expandHome, isRecord } from "../helpers.js";
import { readInstallMetadata } from "../install-metadata.js";
import type { PackageInspection } from "../package.js";
import { isPathInside } from "../path.js";
import {
  type InstalledPluginStatus,
  PluginInstallError,
  type PluginInstallInfo,
  type PluginManagerConfig,
  type PluginManagerConfigEditor,
  type PluginManagerHost,
  type PluginManagerLogger,
  type PluginManagerPluginConfig,
  type PluginManagerPluginStatus,
  type PluginPackagePreview,
} from "../types.js";
import { UploadStagingStore } from "../upload-staging.js";

export interface PluginInstallerOptions {
  config: PluginManagerConfig;
  configPath: string | null;
  configEditor: PluginManagerConfigEditor;
  host: PluginManagerHost;
  coreVersion: string;
  logger: PluginManagerLogger;
  now?: () => number;
}

/** Shared paths, config metadata and host lookups used by installer operations. */
export class InstallerRuntime {
  readonly config: PluginManagerConfig;
  readonly configPath: string | null;
  readonly configEditor: PluginManagerConfigEditor;
  readonly host: PluginManagerHost;
  readonly coreVersion: string;
  readonly logger: PluginManagerLogger;
  readonly now: () => number;
  readonly pluginsDir: string;
  readonly managedRoot: string;
  readonly stagingRoot: string;
  readonly backupsRoot: string;
  readonly trashRoot: string;
  readonly configTx: PluginConfigTransactions;
  readonly staging: UploadStagingStore;
  readonly backups: PluginBackupStore;

  constructor(options: PluginInstallerOptions) {
    this.config = options.config;
    this.configPath = options.configPath;
    this.configEditor = options.configEditor;
    this.host = options.host;
    this.coreVersion = options.coreVersion;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.pluginsDir = resolve(options.config.storage.plugins_dir);
    this.managedRoot = join(this.pluginsDir, ".managed");
    this.stagingRoot = join(this.managedRoot, ".staging");
    this.backupsRoot = join(this.managedRoot, ".backups");
    this.trashRoot = join(this.managedRoot, ".trash");
    this.configTx = new PluginConfigTransactions({
      configEditor: this.configEditor,
      configPath: this.configPath,
      logger: this.logger,
    });
    this.staging = new UploadStagingStore({ root: this.stagingRoot, now: this.now });
    this.backups = new PluginBackupStore({
      root: this.backupsRoot,
      managedPath: (id) => this.managedPath(id),
      now: this.now,
      logger: this.logger,
    });
  }

  isManaged(id: string): boolean {
    if (!PLUGIN_ID_PATTERN.test(id)) return false;
    const entry = this.pluginConfig(id);
    if (entry === undefined || entry.path === undefined) return false;
    return resolve(this.resolveConfigPath(entry.path)) === this.managedPath(id);
  }

  managedPath(id: string): string {
    if (!PLUGIN_ID_PATTERN.test(id)) {
      throw new PluginInstallError(400, "package_invalid", `Invalid plugin id: ${id}`);
    }
    return join(this.managedRoot, id);
  }

  pluginConfig(id: string): PluginManagerPluginConfig | undefined {
    if (!PLUGIN_ID_PATTERN.test(id) || !Object.hasOwn(this.config.plugins, id)) {
      return undefined;
    }
    return this.config.plugins[id];
  }

  resolveInputPath(value: string): string {
    const expanded = expandHome(value.trim());
    if (isAbsolute(expanded)) return resolve(expanded);
    const base = this.configPath === null ? process.cwd() : dirname(this.configPath);
    return resolve(base, expanded);
  }

  resolveConfigPath(value: string): string {
    return this.resolveInputPath(value);
  }

  findStatus(id: string): PluginManagerPluginStatus | undefined {
    return this.host.status().plugins.find((plugin) => plugin.id === id);
  }

  failedStatus(id: string, error: string, version: string | null): InstalledPluginStatus {
    const entry = this.pluginConfig(id);
    return {
      id,
      name: id,
      version: version ?? "-",
      apiVersion: PLUGIN_API_VERSION,
      description: null,
      status: "failed",
      error,
      capabilities: [],
      commands: [],
      source: entry?.path ?? entry?.package ?? this.managedPath(id),
      sourceKind: entry?.package === undefined ? "path" : "package",
      loadedAt: null,
      managed: true,
      admin: { routes: 0, pages: [] },
    };
  }

  assertHostStarted(): void {
    if (!this.host.started) {
      throw new PluginInstallError(503, "install_failed", "插件宿主尚未启动。");
    }
  }

  assertConfigEnabled(): void {
    if (!this.configEditor.enabled) {
      throw new PluginInstallError(
        409,
        "config_unavailable",
        "当前进程没有关联配置文件路径，无法安装插件。",
      );
    }
  }

  async existing(id: string): Promise<PluginPackagePreview["existing"]> {
    const entry = this.pluginConfig(id);
    if (entry === undefined) return null;
    const status = this.findStatus(id);
    const statusVersion = status?.version;
    const version =
      statusVersion !== undefined && statusVersion !== "-"
        ? statusVersion
        : await this.packageVersion(entry);
    return {
      id,
      version: version ?? "-",
      status: status?.status ?? "disabled",
      managed: this.isManaged(id),
      sourceKind: entry.package === undefined ? "path" : "package",
    };
  }

  async installInfo(id: string, previousVersion: string | null): Promise<PluginInstallInfo> {
    const managed = this.isManaged(id);
    const metadata = managed ? await readInstallMetadata(this.managedPath(id)) : null;
    const backups = managed ? await this.backups.list(id) : [];
    const entry = this.pluginConfig(id);
    return {
      managed,
      sourceKind: entry?.package === undefined ? "path" : "package",
      archiveName: metadata?.archiveName ?? null,
      archiveSha256: metadata?.archiveSha256 ?? null,
      installedAt: metadata?.installedAt ?? null,
      previousVersion,
      backups: backups.length,
    };
  }

  packagePreview(
    uploadId: string | null,
    archive: PluginPackagePreview["archive"],
    inspection: PackageInspection,
    existing: PluginPackagePreview["existing"],
    snapshot: { hash: string | null; path: string | null },
  ): PluginPackagePreview {
    const manifest = inspection.manifest;
    return {
      uploadId,
      archive,
      manifest: {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        apiVersion: manifest.apiVersion,
        description: manifest.description ?? null,
        capabilities: [...(manifest.capabilities ?? [])],
        engines: { opencodeQq: manifest.engines?.opencodeQq ?? null },
        ui: inspection.ui,
      },
      entry: inspection.entry,
      packageName: inspection.packageName,
      files: inspection.files,
      bytes: inspection.bytes,
      warnings: [...inspection.warnings],
      existing,
      configHash: snapshot.hash,
      configPath: snapshot.path,
    };
  }

  configSnapshot(): Promise<{ hash: string | null; path: string | null }> {
    return this.configTx.snapshot();
  }

  writeManagedEntry(
    id: string,
    path: string,
    enable: boolean,
    expectedHash?: string,
  ): ReturnType<PluginConfigTransactions["writeManagedEntry"]> {
    return this.configTx.writeManagedEntry(id, path, enable, expectedHash);
  }

  deleteConfigEntry(
    id: string,
    expectedHash?: string,
  ): ReturnType<PluginConfigTransactions["deleteEntry"]> {
    return this.configTx.deleteEntry(id, expectedHash);
  }

  cleanupStale(): Promise<void> {
    return this.staging.cleanupStale(this.trashRoot);
  }

  async packageVersion(entry: { path?: string; package?: string }): Promise<string | null> {
    if (entry.path === undefined) return null;
    return this.versionAt(this.resolveConfigPath(entry.path));
  }

  async versionAt(path: string): Promise<string | null> {
    const info = await stat(path).catch(() => null);
    if (info === null) return null;
    const packageJsonPath = info.isFile()
      ? join(dirname(path), "package.json")
      : join(path, "package.json");
    try {
      const parsed: unknown = JSON.parse(await readFile(packageJsonPath, "utf8"));
      if (!isRecord(parsed) || !isRecord(parsed.opencodeQq)) return null;
      const version = parsed.opencodeQq.version;
      return typeof version === "string" && version.length > 0 ? version : null;
    } catch {
      return null;
    }
  }

  async deleteData(id: string, warnings: Set<string>): Promise<boolean> {
    if (!PLUGIN_ID_PATTERN.test(id)) {
      warnings.add("Refusing to delete plugin data for an invalid plugin id.");
      return false;
    }
    const dataPath = join(this.pluginsDir, id);
    if (!isPathInside(this.pluginsDir, dataPath, { allowRoot: false })) {
      warnings.add("Refusing to delete plugin data outside the plugin directory.");
      return false;
    }
    const real = await realpath(dataPath).catch(() => null);
    if (real === null) return true;
    const realRoot = await realpath(this.pluginsDir).catch(() => this.pluginsDir);
    const rel = relative(realRoot, real);
    if (
      rel.length === 0 ||
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel) ||
      rel === ".managed" ||
      rel.startsWith(`.managed${sep}`)
    ) {
      warnings.add("Refusing to delete plugin data outside the plugin data directory.");
      return false;
    }
    try {
      await rm(dataPath, { recursive: true, force: true });
      return true;
    } catch (error) {
      warnings.add(`Plugin data could not be deleted: ${errorMessage(error)}`);
      return false;
    }
  }

  async resolveLocalDirectory(path: string): Promise<string> {
    const absolute = this.resolveInputPath(path);
    const real = await realpath(absolute).catch(() => null);
    if (real === null) {
      throw new PluginInstallError(400, "package_invalid", "Local plugin path does not exist.");
    }
    const info = await stat(real).catch(() => null);
    if (info === null || !info.isDirectory()) {
      throw new PluginInstallError(
        400,
        "package_invalid",
        "Local plugin path must be a directory.",
      );
    }
    return real;
  }

  async assertLocalPathAllowed(path: string): Promise<void> {
    const [realManaged, realPlugins] = await Promise.all([
      realpath(this.managedRoot).catch(() => null),
      realpath(this.pluginsDir).catch(() => null),
    ]);
    if (
      isPathInside(this.managedRoot, path) ||
      (realManaged !== null && isPathInside(realManaged, path)) ||
      isPathInside(this.pluginsDir, path) ||
      (realPlugins !== null && isPathInside(realPlugins, path))
    ) {
      throw new PluginInstallError(
        409,
        "package_conflict",
        "Local plugin path must not point inside the plugin directory or its managed/data subdirectories.",
      );
    }
  }
}
