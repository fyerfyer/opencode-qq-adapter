import { defineCommand, type PluginCommands } from "@opencode-qq/plugin-sdk";
import type { AutomationOptions, AutomationSchedule } from "./options.js";
import type { AutomationScheduler, JobRunResult } from "./scheduler.js";
import type { AutomationStore } from "./store.js";

export interface AutomationCommandDeps {
  options: AutomationOptions;
  scheduler: AutomationScheduler;
  store: AutomationStore;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scheduleLabel(schedule: AutomationSchedule): string {
  if (schedule.type === "cron") {
    return `cron ${schedule.expr}${schedule.timezone !== undefined ? ` (${schedule.timezone})` : ""}`;
  }
  if (schedule.type === "every") {
    return `every ${schedule.ms}ms`;
  }
  return `at ${schedule.at}`;
}

function formatTimestamp(value: number | null): string {
  return value === null ? "—" : new Date(value).toISOString();
}

function formatRunResult(result: JobRunResult): string {
  switch (result.status) {
    case "sent":
      return `任务 ${result.jobId} 已执行：推送 ${result.delivered ?? 0} 条。`;
    case "initialized":
      return `任务 ${result.jobId} 首次拉取完成：已记录 ${result.items ?? 0} 条，不推送。`;
    case "not_modified":
      return `任务 ${result.jobId} 已执行：内容未变化。`;
    case "no_new_items":
      return `任务 ${result.jobId} 已执行：没有新内容。`;
    case "quiet_hours":
      return `任务 ${result.jobId} 当前处于静默时段，已延后 5 分钟检查。`;
    case "error":
      return `任务 ${result.jobId} 执行失败：${result.error ?? "未知错误"}`;
    default:
      return `任务 ${result.jobId} 已执行。`;
  }
}

export function registerAutomationCommands(
  commands: PluginCommands,
  deps: AutomationCommandDeps,
): void {
  const { options, scheduler, store } = deps;

  commands.register(
    defineCommand({
      name: "automation",
      description: "查看或手动执行自动化订阅任务",
      usage: "automation list | automation run <任务ID>",
      roles: ["owner"],
      chats: ["private"],
      async handler(command) {
        const sub = command.args[0]?.toLowerCase() ?? "list";
        if (sub === "list") {
          if (options.jobs.length === 0) return "还没有配置自动化任务。";
          const lines = [`自动化任务（${options.jobs.length} 个）：`];
          for (const job of options.jobs) {
            const state = store.loadJob(job.id);
            const status = state?.lastStatus ?? "未运行";
            const next = formatTimestamp(state?.nextRunAt ?? null);
            const error = state?.lastError ? `；最近错误：${state.lastError}` : "";
            lines.push(
              `- ${job.id} [${job.enabled ? "启用" : "停用"}] 调度：${scheduleLabel(job.schedule)}；状态：${status}；下次：${next}${error}`,
            );
          }
          return lines.join("\n");
        }
        if (sub === "run") {
          const jobId = command.args[1];
          if (jobId === undefined || jobId.trim().length === 0) {
            return "用法：!automation run <任务ID>";
          }
          try {
            const result = await scheduler.runJob(jobId.trim());
            return formatRunResult(result);
          } catch (error) {
            const message = errorMessage(error);
            if (message.includes("unknown automation job")) {
              return `未知任务：${jobId}`;
            }
            return `任务 ${jobId} 执行失败：${message}`;
          }
        }
        return "用法：!automation list | !automation run <任务ID>";
      },
    }),
  );
}
