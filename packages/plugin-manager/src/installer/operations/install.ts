import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { extractZip } from "../../archive.js";
import { UPLOAD_ID_PATTERN } from "../../constants.js";
import { errorMessage, pathExists, pathsMatch } from "../../helpers.js";
import { writeInstallMetadata } from "../../install-metadata.js";
import { inspectPackage } from "../../package.js";
import {
  PLUGIN_ARCHIVE_LIMITS,
  type PluginActionResult,
  PluginInstallError,
  type PluginPackagePreview,
} from "../../types.js";
import type { StagingMeta } from "../../upload-staging.js";
import type { InstallerRuntime } from "../runtime.js";

export async function previewUpload(
  runtime: InstallerRuntime,
  input: { buffer: Buffer; filename: string },
): Promise<PluginPackagePreview> {
  await runtime.cleanupStale();
  if (input.buffer.byteLength > PLUGIN_ARCHIVE_LIMITS.maxArchiveBytes) {
    throw new PluginInstallError(
      413,
      "archive_too_large",
      `ZIP is larger than ${PLUGIN_ARCHIVE_LIMITS.maxArchiveBytes} bytes`,
    );
  }
  const uploadId = randomUUID();
  const staging = runtime.staging.pathFor(uploadId);
  const packageDir = join(staging, "package");
  const sha256 = createHash("sha256").update(input.buffer).digest("hex");

  await runtime.staging.createDir(uploadId);
  try {
    const extracted = await extractZip(input.buffer, packageDir);
    const inspection = await inspectPackage(extracted.root, {
      coreVersion: runtime.coreVersion,
      source: "upload",
      files: extracted.files,
      bytes: extracted.bytes,
    });
    const meta: StagingMeta = {
      filename: input.filename,
      bytes: input.buffer.byteLength,
      sha256,
      uploadedAt: runtime.now(),
      packageRoot: relative(staging, extracted.root).split(sep).join("/"),
    };
    await runtime.staging.writeMeta(staging, meta);
    const snapshot = await runtime.configSnapshot();
    return runtime.packagePreview(
      uploadId,
      { name: input.filename, bytes: input.buffer.byteLength, sha256 },
      inspection,
      await runtime.existing(inspection.manifest.id),
      snapshot,
    );
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function installUpload(
  runtime: InstallerRuntime,
  uploadId: string,
  enable: boolean,
  expectedHash?: string,
): Promise<PluginActionResult> {
  runtime.assertHostStarted();
  runtime.assertConfigEnabled();
  if (!UPLOAD_ID_PATTERN.test(uploadId)) {
    throw new PluginInstallError(404, "upload_not_found", "Uploaded package was not found.");
  }

  const staging = runtime.staging.pathFor(uploadId);
  const meta = await runtime.staging.readMeta(staging);
  if (runtime.now() - meta.uploadedAt > PLUGIN_ARCHIVE_LIMITS.stagingTtlMs) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw new PluginInstallError(
      410,
      "upload_expired",
      "Uploaded package has expired; upload it again.",
    );
  }

  try {
    const packageRoot = runtime.staging.packageRoot(staging, meta);
    const inspection = await inspectPackage(packageRoot, {
      coreVersion: runtime.coreVersion,
      source: "upload",
    });
    const id = inspection.manifest.id;
    const target = runtime.managedPath(id);
    const configured = runtime.pluginConfig(id);
    if (configured !== undefined) {
      const configuredPath =
        configured.path === undefined ? null : runtime.resolveConfigPath(configured.path);
      if (configuredPath === null || resolve(configuredPath) !== target) {
        throw new PluginInstallError(
          409,
          "package_conflict",
          `Plugin ${id} is already configured from a different path.`,
        );
      }
    }

    const existing = await runtime.existing(id);
    const previousVersion =
      existing?.version !== undefined && existing.version !== "-"
        ? existing.version
        : await runtime.versionAt(target);
    const wasManaged = existing?.managed === true;
    const backup =
      (await pathExists(target)) === true
        ? await runtime.backups.create(id, previousVersion ?? "unknown")
        : null;

    try {
      await mkdir(runtime.managedRoot, { recursive: true, mode: 0o700 });
      await rename(packageRoot, target);
    } catch (error) {
      await runtime.backups.restore(target, backup);
      throw error;
    }

    let saved: Awaited<ReturnType<InstallerRuntime["writeManagedEntry"]>>;
    try {
      saved = await runtime.writeManagedEntry(id, target, enable, expectedHash);
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      await runtime.backups.restore(target, backup);
      throw error;
    }

    const warnings = new Set([
      ...inspection.warnings,
      ...saved.warnings,
      ...saved.reload.warnings,
      ...(saved.reload.error === undefined ? [] : [saved.reload.error]),
    ]);
    let reload = saved.reload;
    if (wasManaged) {
      try {
        await runtime.host.reloadPlugin(id);
      } catch (error) {
        const message = errorMessage(error);
        warnings.add(`Plugin reload failed: ${message}`);
        reload = { ...reload, ok: false, error: message };
      }
    }

    const plugin = runtime.findStatus(id);
    if (plugin === undefined) {
      throw new PluginInstallError(
        500,
        "install_failed",
        `Plugin ${id} was installed but did not appear in the plugin host.`,
      );
    }
    if (plugin.status === "failed" && plugin.error !== null) {
      warnings.add(plugin.error);
    }

    try {
      await writeInstallMetadata(target, {
        source: "upload",
        archiveName: meta.filename,
        archiveSha256: meta.sha256,
        installedAt: runtime.now(),
        installedBy: "admin",
      });
    } catch (error) {
      warnings.add("Install metadata could not be written; rollback details may be limited.");
      runtime.logger.warn(
        { err: error, pluginId: id },
        "Failed to write managed plugin install metadata",
      );
    }

    const install = await runtime.installInfo(id, previousVersion ?? null);
    runtime.logger.info(
      { pluginId: id, version: inspection.manifest.version, managed: true },
      "Plugin installed from upload",
    );
    return {
      plugin: { ...plugin, managed: runtime.isManaged(id) },
      install,
      reload,
      warnings: [...warnings],
    };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function previewLocal(
  runtime: InstallerRuntime,
  path: string,
): Promise<PluginPackagePreview> {
  const source = await runtime.resolveLocalDirectory(path);
  const inspection = await inspectPackage(source, {
    coreVersion: runtime.coreVersion,
    source: "local",
  });
  const snapshot = await runtime.configSnapshot();
  return runtime.packagePreview(
    null,
    null,
    inspection,
    await runtime.existing(inspection.manifest.id),
    snapshot,
  );
}

export async function installLocal(
  runtime: InstallerRuntime,
  path: string,
  enable: boolean,
  expectedHash?: string,
): Promise<PluginActionResult> {
  runtime.assertHostStarted();
  runtime.assertConfigEnabled();
  const source = await runtime.resolveLocalDirectory(path);
  await runtime.assertLocalPathAllowed(source);
  const inspection = await inspectPackage(source, {
    coreVersion: runtime.coreVersion,
    source: "local",
  });
  const id = inspection.manifest.id;
  const configured = runtime.pluginConfig(id);

  let samePath = false;
  if (configured !== undefined) {
    const configuredPath =
      configured.path === undefined ? null : runtime.resolveConfigPath(configured.path);
    if (configuredPath === null || !(await pathsMatch(configuredPath, source))) {
      throw new PluginInstallError(
        409,
        "package_conflict",
        `Plugin ${id} is already configured from a different ${configured.package === undefined ? "path" : "package"}.`,
      );
    }
    samePath = true;
  }

  const existing = await runtime.existing(id);
  const previousVersion =
    existing?.version !== undefined && existing.version !== "-" ? existing.version : null;
  const saved = await runtime.writeManagedEntry(id, source, enable, expectedHash);
  const warnings = new Set([
    ...inspection.warnings,
    ...saved.warnings,
    ...saved.reload.warnings,
    ...(saved.reload.error === undefined ? [] : [saved.reload.error]),
  ]);
  let reload = saved.reload;

  if (samePath && enable) {
    try {
      await runtime.host.reloadPlugin(id);
    } catch (error) {
      const message = errorMessage(error);
      warnings.add(`Plugin reload failed: ${message}`);
      reload = { ...reload, ok: false, error: message };
    }
  }

  const plugin = runtime.findStatus(id);
  if (plugin === undefined) {
    throw new PluginInstallError(
      500,
      "install_failed",
      `Plugin ${id} was configured but did not appear in the plugin host.`,
    );
  }
  if (plugin.status === "failed" && plugin.error !== null) {
    warnings.add(plugin.error);
  }

  const install = await runtime.installInfo(id, previousVersion);
  runtime.logger.info(
    { pluginId: id, version: inspection.manifest.version, managed: false },
    "Local plugin configured",
  );
  return {
    plugin: { ...plugin, managed: runtime.isManaged(id) },
    install,
    reload,
    warnings: [...warnings],
  };
}
