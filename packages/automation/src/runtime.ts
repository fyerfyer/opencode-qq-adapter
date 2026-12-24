import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { PluginContext } from "@opencode-qq/plugin-sdk";
import { AutomationDelivery } from "./delivery.js";
import type { AgentCompleteFn } from "./digest.js";
import type { BooleanJudge } from "./filter.js";
import { type AutomationOptions, validateAutomationOwner } from "./options.js";
import { AutomationScheduler, type JudgeProvider, type SchedulerTimer } from "./scheduler.js";
import { AutomationStore } from "./store.js";

export interface AutomationRuntimeDeps {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  judge?: BooleanJudge | JudgeProvider | null;
  complete?: AgentCompleteFn;
  timer?: SchedulerTimer;
}

export interface AutomationRuntime {
  options: AutomationOptions;
  databasePath: string;
  store: AutomationStore;
  delivery: AutomationDelivery;
  scheduler: AutomationScheduler;
  dispose(): Promise<void>;
}

export function createAutomationRuntime(
  context: PluginContext<AutomationOptions>,
  deps: AutomationRuntimeDeps = {},
): AutomationRuntime {
  const options = context.config;
  validateAutomationOwner(options, context.ownerQqs);
  mkdirSync(context.dataDir, { recursive: true, mode: 0o700 });
  const databasePath = join(context.dataDir, "automation.db");
  const store = new AutomationStore(databasePath);
  const delivery = new AutomationDelivery(options.ownerQq, context.messages);

  const complete: AgentCompleteFn =
    deps.complete ??
    ((prompt, completeOptions) =>
      context.agent
        .complete({
          prompt,
          timeoutMs: completeOptions.timeoutMs,
          label: "automation.digest",
          ...(completeOptions.signal !== undefined ? { signal: completeOptions.signal } : {}),
        })
        .then((result) => result.text));

  const scheduler = new AutomationScheduler({
    options,
    store,
    delivery,
    logger: context.logger,
    ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.judge !== undefined ? { judge: deps.judge } : {}),
    complete,
    ...(deps.timer !== undefined ? { timer: deps.timer } : {}),
  });

  let disposed = false;
  return {
    options,
    databasePath,
    store,
    delivery,
    scheduler,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await scheduler.stop();
      store.close();
    },
  };
}
