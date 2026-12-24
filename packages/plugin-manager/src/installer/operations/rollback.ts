import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, pathExists } from "../../helpers.js";
import {
  type InstalledPluginStatus,
  type PluginActionResult,
  PluginInstallError,
  type PluginManagerConfigReloadResult,
} from "../../types.js";
import type { InstallerRuntime } from "../runtime.js";

export async function rollback(runtime: InstallerRuntime, id: string): Promise<PluginActionResult> {
  runtime.assertHostStarted();
  if (!runtime.isManaged(id)) {
    throw new PluginInstallError(
      409,
      "package_conflict",
      `Plugin ${id} is not installed from a managed package.`,
    );
  }
  const target = runtime.managedPath(id);
  const backups = await runtime.backups.list(id);
  const newest = backups[0];
  if (newest === undefined) {
    throw new PluginInstallError(409, "no_backup", `Plugin ${id} has no backup to roll back to.`);
  }

  const warnings = new Set<string>();
  const trash = join(runtime.trashRoot, randomUUID());
  await mkdir(runtime.trashRoot, { recursive: true, mode: 0o700 });
  const currentExists = (await pathExists(target)) === true;
  const previousVersion = currentExists ? await runtime.versionAt(target) : null;
  if (currentExists) {
    await rename(target, trash);
  }
  try {
    await rename(newest.path, target);
  } catch (error) {
    if (currentExists) {
      await rename(trash, target).catch(() => undefined);
    }
    throw new PluginInstallError(
      500,
      "install_failed",
      `Failed to restore the backup for plugin ${id}: ${errorMessage(error)}`,
    );
  }

  let reloadError: string | null = null;
  try {
    const status = await runtime.host.reloadPlugin(id);
    if (status === "failed") reloadError = `Plugin ${id} failed to load after rollback.`;
  } catch (error) {
    reloadError = errorMessage(error);
  }
  if (reloadError !== null) {
    return recoverFailedRollback(runtime, id, {
      target,
      trash,
      currentExists,
      previousVersion,
      reloadError,
      warnings,
    });
  }

  await rm(trash, { recursive: true, force: true }).catch(() => undefined);

  const found = runtime.findStatus(id);
  if (found === undefined) {
    const version = (await runtime.versionAt(target)) ?? null;
    const error = `Plugin ${id} did not appear in the plugin host after rollback.`;
    warnings.add(error);
    return {
      plugin: runtime.failedStatus(id, error, version),
      install: await runtime.installInfo(id, null),
      reload: {
        ok: false,
        applied: [],
        restartRequired: [],
        warnings: [...warnings],
        error,
      },
      warnings: [...warnings],
    };
  }

  const plugin: InstalledPluginStatus = { ...found, managed: runtime.isManaged(id) };
  if (plugin.status === "failed" && plugin.error !== null) {
    warnings.add(plugin.error);
  }
  const reload: PluginManagerConfigReloadResult = {
    ok: plugin.status !== "failed",
    applied: [],
    restartRequired: [],
    warnings: [...warnings],
  };

  const install = await runtime.installInfo(id, null);
  runtime.logger.info(
    { pluginId: id, backup: newest.name, status: plugin.status },
    "Plugin rolled back",
  );
  return { plugin, install, reload, warnings: [...warnings] };
}

/**
 * A rollback reload failed: preserve the restored (broken) version in
 * backups, bring the pre-rollback version back, and report a degraded result.
 * The trash copy is only removed when the rollback actually succeeded.
 */
async function recoverFailedRollback(
  runtime: InstallerRuntime,
  id: string,
  input: {
    target: string;
    trash: string;
    currentExists: boolean;
    previousVersion: string | null;
    reloadError: string;
    warnings: Set<string>;
  },
): Promise<PluginActionResult> {
  input.warnings.add(`Rollback failed: ${input.reloadError}`);
  const failedVersion = (await runtime.versionAt(input.target)) ?? "unknown";
  let quarantined = false;
  try {
    await runtime.backups.create(id, `failed-${failedVersion}`);
    quarantined = true;
  } catch (error) {
    input.warnings.add(
      `The failed plugin version could not be moved to backups: ${errorMessage(error)}`,
    );
  }

  const targetExists = (await pathExists(input.target)) === true;
  let restored = false;
  let restoredLoaded = false;
  if (input.currentExists && !targetExists) {
    try {
      await rename(input.trash, input.target);
      restored = true;
    } catch (error) {
      input.warnings.add(
        `The previous plugin version could not be restored; its files remain at ${input.trash}: ${errorMessage(error)}`,
      );
    }
  } else if (input.currentExists) {
    input.warnings.add(
      `The previous plugin version could not be restored automatically; its files remain at ${input.trash}.`,
    );
  }

  if (restored) {
    try {
      const status = await runtime.host.reloadPlugin(id);
      restoredLoaded = status === "loaded";
      if (status === "failed") {
        input.warnings.add("The previous plugin version was restored on disk but failed to load.");
      }
    } catch (error) {
      input.warnings.add(
        `The previous plugin version was restored on disk but its reload failed: ${errorMessage(error)}`,
      );
    }
    input.warnings.add(
      `Restored the pre-rollback version${input.previousVersion === null ? "" : ` (${input.previousVersion})`} after the failed rollback.`,
    );
  } else if (!input.currentExists) {
    input.warnings.add(
      "There was no pre-rollback version on disk, so the failed rollback could not be undone.",
    );
  }

  const version = restored
    ? (input.previousVersion ?? (await runtime.versionAt(input.target)))
    : ((await runtime.versionAt(input.target)) ?? input.previousVersion);
  const current = restoredLoaded ? runtime.findStatus(id) : undefined;
  const plugin: InstalledPluginStatus =
    current === undefined
      ? runtime.failedStatus(id, `Rollback failed: ${input.reloadError}`, version)
      : { ...current, managed: runtime.isManaged(id) };
  runtime.logger.warn(
    { pluginId: id, reloadError: input.reloadError, quarantined, restored },
    "Plugin rollback failed; previous version restoration attempted",
  );
  return {
    plugin,
    install: await runtime.installInfo(id, null),
    reload: {
      ok: false,
      applied: [],
      restartRequired: [],
      warnings: [...input.warnings],
      error: input.reloadError,
    },
    warnings: [...input.warnings],
  };
}
