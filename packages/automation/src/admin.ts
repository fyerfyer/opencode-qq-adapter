import type { PluginAdmin, PluginAdminResult } from "@opencode-qq/plugin-sdk";
import type { AutomationOptions } from "./options.js";
import type { AutomationScheduler } from "./scheduler.js";

export interface AutomationAdminDeps {
  options: AutomationOptions;
  scheduler: AutomationScheduler;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: code, message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** Register authenticated admin routes under `/admin/api/plugins/automation`. */
export function registerAutomationAdmin(admin: PluginAdmin, deps: AutomationAdminDeps): void {
  const { options, scheduler } = deps;

  admin.route("GET", "/status", (): PluginAdminResult => {
    return {
      ownerQq: options.ownerQq,
      timezone: options.timezone,
      quietHours: options.quietHours,
      maxItemsPerDigest: options.maxItemsPerDigest,
      digestMaxChars: options.digestMaxChars,
      fetchTimeoutMs: options.fetchTimeoutMs,
      retryBaseMs: options.retryBaseMs,
      retryMaxMs: options.retryMaxMs,
      jobs: scheduler.status(),
    };
  });

  admin.route("POST", "/jobs/:id/run", async ({ params }): Promise<PluginAdminResult> => {
    const jobId = params.id;
    if (jobId === undefined || jobId.length === 0) {
      return jsonError(400, "missing_job_id", "缺少任务 ID。");
    }
    try {
      const result = await scheduler.runJob(jobId);
      return { ...result } as Record<string, unknown>;
    } catch (error) {
      const message = errorMessage(error);
      if (message.includes("unknown automation job")) {
        return jsonError(404, "unknown_job", `未知任务：${jobId}`);
      }
      if (message.includes("scheduler is stopped")) {
        return jsonError(409, "scheduler_stopped", "调度器已停止。");
      }
      return jsonError(500, "run_failed", message);
    }
  });
}
