import { rm } from "node:fs/promises";
import { PLUGIN_ID_PATTERN } from "../../constants.js";
import { errorMessage } from "../../helpers.js";
import { PluginInstallError, type PluginUninstallResult } from "../../types.js";
import type { InstallerRuntime } from "../runtime.js";

export async function uninstall(
  runtime: InstallerRuntime,
  id: string,
  deleteData: boolean,
  expectedHash?: string,
): Promise<PluginUninstallResult> {
  runtime.assertHostStarted();
  runtime.assertConfigEnabled();
  if (!PLUGIN_ID_PATTERN.test(id) || runtime.pluginConfig(id) === undefined) {
    throw new PluginInstallError(404, "plugin_not_found", `Plugin ${id} is not configured.`);
  }

  const managed = runtime.isManaged(id);
  const saved = await runtime.deleteConfigEntry(id, expectedHash);
  const warnings = new Set([
    ...saved.warnings,
    ...saved.reload.warnings,
    ...(saved.reload.error === undefined ? [] : [saved.reload.error]),
  ]);
  const configRemoved = true;

  if (!saved.reload.ok) {
    warnings.add("Configuration reload failed; code and data were kept for a retry.");
    return {
      configRemoved,
      codeRemoved: false,
      dataDeleted: false,
      reload: saved.reload,
      warnings: [...warnings],
    };
  }

  let codeRemoved = false;
  if (managed) {
    const target = runtime.managedPath(id);
    try {
      await rm(target, { recursive: true, force: true });
      codeRemoved = true;
    } catch (error) {
      warnings.add(`Managed plugin code could not be removed: ${errorMessage(error)}`);
    }
    if (codeRemoved) {
      try {
        await runtime.backups.removeAll(id);
      } catch (error) {
        warnings.add(`Managed plugin backups could not be removed: ${errorMessage(error)}`);
      }
    }
  }

  let dataDeleted = false;
  if (deleteData) {
    dataDeleted = await runtime.deleteData(id, warnings);
  }

  runtime.logger.info({ pluginId: id, managed, deleteData }, "Plugin uninstalled");
  return {
    configRemoved,
    codeRemoved,
    dataDeleted,
    reload: saved.reload,
    warnings: [...warnings],
  };
}
