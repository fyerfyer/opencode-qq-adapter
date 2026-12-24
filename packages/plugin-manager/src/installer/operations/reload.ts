import { PLUGIN_ID_PATTERN } from "../../constants.js";
import { errorMessage } from "../../helpers.js";
import {
  type InstalledPluginStatus,
  type PluginActionResult,
  PluginInstallError,
} from "../../types.js";
import type { InstallerRuntime } from "../runtime.js";

export async function reload(runtime: InstallerRuntime, id: string): Promise<PluginActionResult> {
  runtime.assertHostStarted();
  if (!PLUGIN_ID_PATTERN.test(id) || runtime.pluginConfig(id) === undefined) {
    throw new PluginInstallError(404, "plugin_not_found", `Plugin ${id} is not configured.`);
  }
  try {
    await runtime.host.reloadPlugin(id);
  } catch (error) {
    throw new PluginInstallError(
      500,
      "install_failed",
      `Failed to reload plugin ${id}: ${errorMessage(error)}`,
    );
  }
  const found = runtime.findStatus(id);
  if (found === undefined) {
    throw new PluginInstallError(
      500,
      "install_failed",
      `Plugin ${id} did not appear in the plugin host after reloading.`,
    );
  }
  const plugin: InstalledPluginStatus = { ...found, managed: runtime.isManaged(id) };
  const warnings = plugin.error === null ? [] : [plugin.error];
  return {
    plugin,
    install: await runtime.installInfo(id, null),
    reload: {
      ok: plugin.status !== "failed",
      applied: [],
      restartRequired: [],
      warnings,
    },
    warnings,
  };
}
