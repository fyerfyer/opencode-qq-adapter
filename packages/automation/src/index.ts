import { definePlugin, type PluginContext } from "@opencode-qq/plugin-sdk";
import { registerAutomationAdmin } from "./admin.js";
import { registerAutomationCommands } from "./commands.js";
import { type AutomationOptions, parseAutomationOptions } from "./options.js";
import { type AutomationRuntime, createAutomationRuntime } from "./runtime.js";

const runtimes = new WeakMap<PluginContext<AutomationOptions>, AutomationRuntime>();

export type { AutomationOptions } from "./options.js";

export default definePlugin<AutomationOptions>({
  options: { parse: parseAutomationOptions },
  setup(context) {
    const runtime = createAutomationRuntime(context);
    runtimes.set(context, runtime);
    registerAutomationCommands(context.commands, runtime);
    registerAutomationAdmin(context.admin, runtime);
    return async () => {
      if (runtimes.get(context) === runtime) runtimes.delete(context);
      await runtime.dispose();
    };
  },
  start(context) {
    const runtime = runtimes.get(context);
    if (runtime === undefined) {
      throw new Error("automation plugin setup has not run");
    }
    runtime.scheduler.start();
  },
  async stop(context) {
    const runtime = runtimes.get(context);
    if (runtime === undefined) return;
    await runtime.scheduler.stop();
  },
});
