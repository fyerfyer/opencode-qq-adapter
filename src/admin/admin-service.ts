import type { PluginActionResult, PluginUninstallResult } from "@opencode-qq/plugin-manager";
import type { Logger } from "pino";
import { isChatProjectId } from "../chat/project.js";
import { ConfigEditor, type ConfigSaveResult } from "../config/editor.js";
import type { ConfigReloadResult } from "../config/reload.js";
import type { AppConfig } from "../config/schema.js";
import type { ConversationManager } from "../conversation/manager.js";
import type { AuditEntry } from "../domain/audit.js";
import type { TraceDetail, TraceQuery, TraceSummaryPage } from "../domain/trace.js";
import type { AuditTrail } from "../observability/audit.js";
import type { HealthService } from "../observability/health.js";
import type { PluginHost } from "../plugins/host.js";
import type { AgentPort } from "../ports/agent.js";
import type { OneBotStatus } from "../ports/onebot.js";
import type {
  AuditQuery,
  AuditQueryResult,
  StorePort,
  UsageRangeQuery,
  UsageRangeResult,
} from "../ports/store.js";
import { MaintenanceBusyError } from "../util/errors.js";
import {
  AdminAuth,
  type AdminBootstrap,
  type AdminLoginResult,
  type AdminRequestMeta,
} from "./auth.js";
import { AdminConnectionService } from "./connections.js";
import { AdminError } from "./errors.js";
import { NapCatLoginService } from "./napcat-login.js";
import { AdminOpenCodeService } from "./opencode-admin.js";
import {
  type AdminPluginHostStatus,
  AdminPluginService,
  type AdminPluginStatus,
  type PluginOptionsSnapshot,
} from "./plugin-service.js";
import { AdminSettingsService } from "./settings-service.js";

export type { OpenCodeReloadResult } from "../opencode/reload-coordinator.js";
export type { ConnectionSaveResult, ConnectionsSnapshot } from "./connections.js";
export { AdminError } from "./errors.js";
export type {
  AdminPluginHostStatus,
  AdminPluginStatus,
  PluginOptionsSnapshot,
} from "./plugin-service.js";
export type { AccessSnapshot, TriggersSaveResult, TriggersSnapshot } from "./settings-service.js";

export interface AdminServiceOptions {
  config: AppConfig;
  configPath: string | null;
  version: string;
  store: StorePort;
  health: HealthService;
  agent: AgentPort;
  conversations: ConversationManager;
  audit: AuditTrail;
  plugins?: PluginHost;
  logger: Logger;
  reloadConfig: () => Promise<ConfigReloadResult>;
  /** Hold the bridge idle across plugin config/code mutations. */
  withPluginMaintenance?: <T>(task: () => Promise<T>) => Promise<T>;
  initialPassword?: string;
  promptRoot?: string;
  /** Override the OpenCode config root used by MCP/Skills management. */
  openCodeConfigDir?: string;
  /** Live OneBot status for the NapCat login panel (injected in tests). */
  onebotStatus?: () => Pick<OneBotStatus, "connected" | "loginOk" | "online" | "selfId">;
  /** Test hook for token expiry. */
  now?: () => number;
}

/**
 * Thin admin facade: authentication/session lifecycle, overview/observability,
 * config reload, and maintenance-gated plugin mutations. Domain collaborators
 * live in their own modules (settings, OpenCode, connections, plugins, NapCat).
 */
export class AdminService {
  readonly auth: AdminAuth;
  readonly configEditor: ConfigEditor;
  readonly settings: AdminSettingsService;
  readonly connectionService: AdminConnectionService;
  readonly pluginService: AdminPluginService;
  readonly openCode: AdminOpenCodeService;
  readonly napcatLogin: NapCatLoginService;
  readonly #config: AppConfig;
  readonly #configPath: string | null;
  readonly #version: string;
  readonly #store: StorePort;
  readonly #health: HealthService;
  readonly #agent: AgentPort;
  readonly #audit: AuditTrail;
  readonly #logger: Logger;
  readonly #withPluginMaintenance: <T>(task: () => Promise<T>) => Promise<T>;

  constructor(options: AdminServiceOptions) {
    this.#config = options.config;
    this.#configPath = options.configPath;
    this.#version = options.version;
    this.#store = options.store;
    this.#health = options.health;
    this.#agent = options.agent;
    this.#audit = options.audit;
    this.#logger = options.logger;
    this.#withPluginMaintenance = options.withPluginMaintenance ?? ((task) => task());
    this.auth = new AdminAuth({
      store: options.store,
      sessionHours: options.config.admin.session_hours,
      loginAttempts: options.config.admin.login_attempts,
      initialPassword: options.initialPassword,
    });
    this.configEditor = new ConfigEditor({
      configPath: options.configPath,
      reload: options.reloadConfig,
      logger: options.logger,
    });
    this.settings = new AdminSettingsService({
      config: options.config,
      configPath: options.configPath,
      configEditor: this.configEditor,
      store: options.store,
      agent: options.agent,
      audit: options.audit,
    });
    this.openCode = new AdminOpenCodeService({
      config: options.config,
      agent: options.agent,
      conversations: options.conversations,
      audit: options.audit,
      logger: options.logger,
      ...(options.promptRoot !== undefined ? { promptRoot: options.promptRoot } : {}),
      ...(options.openCodeConfigDir !== undefined
        ? { openCodeConfigDir: options.openCodeConfigDir }
        : {}),
    });
    this.connectionService = new AdminConnectionService({
      config: options.config,
      configPath: options.configPath,
      configEditor: this.configEditor,
      health: options.health,
      plugins: options.plugins,
      audit: options.audit,
      logger: options.logger,
    });
    this.pluginService = new AdminPluginService({
      config: options.config,
      configPath: options.configPath,
      version: options.version,
      configEditor: this.configEditor,
      host: options.plugins,
      audit: options.audit,
      logger: options.logger,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    this.napcatLogin = new NapCatLoginService({
      config: options.config,
      ...(options.onebotStatus !== undefined ? { onebotStatus: options.onebotStatus } : {}),
    });
  }

  dispose(): void {
    this.openCode.dispose();
  }

  get configPath(): string | null {
    return this.#configPath;
  }

  updateSettings(): void {
    this.auth.updateSettings(this.#config.admin.session_hours, this.#config.admin.login_attempts);
  }

  async start(): Promise<AdminBootstrap> {
    const bootstrap = await this.auth.start();
    this.#logger.info(
      { created: bootstrap.created, username: bootstrap.username },
      "Admin authentication initialized",
    );
    return bootstrap;
  }

  async login(password: string, meta: AdminRequestMeta): Promise<AdminLoginResult> {
    const result = await this.auth.login(password, meta);
    this.record({
      action: result.ok ? "admin.login" : "admin.login.failed",
      detail: {
        ip: meta.ip,
        reason: result.ok ? undefined : result.reason,
      },
    });
    return result;
  }

  logout(token: string | undefined): void {
    this.auth.logout(token);
    this.record({ action: "admin.logout", detail: {} });
  }

  async changePassword(
    currentPassword: string,
    nextPassword: string,
    token: string,
    meta: AdminRequestMeta,
  ): Promise<{ csrfToken: string }> {
    const result = await this.auth.changePassword(currentPassword, nextPassword, token, meta);
    if (!result.ok) throw new AdminError(400, "password_rejected", result.reason);
    this.record({ action: "admin.password.changed", detail: {} });
    return { csrfToken: result.csrfToken };
  }

  async overview(): Promise<Record<string, unknown>> {
    const status = await this.#health.snapshot();
    const today = dayKey();
    const activeRuns = [
      ...this.#store.runs.listByStatus("running"),
      ...this.#store.runs.listByStatus("waiting_permission"),
      ...this.#store.runs.listByStatus("queued"),
    ];
    const pendingApprovals = this.#store.approvals.listPending();
    const conversationCount = this.#store.conversations.count();
    return {
      status,
      version: this.#version,
      agentEvents: this.#agent.eventStatus(),
      config: {
        path: this.#configPath,
        users: Object.keys(this.#config.users).length,
        projects: Object.keys(this.#config.projects).filter((id) => !isChatProjectId(id)).length,
        hiddenProjects: Object.entries(this.#config.projects).filter(
          ([id, project]) => project.hidden && !isChatProjectId(id),
        ).length,
        features: this.#config.features,
      },
      counts: {
        conversations: conversationCount,
        pendingApprovals: pendingApprovals.length,
        activeRuns: activeRuns.length,
      },
      usageToday: this.#store.usage.listDaily(today),
      activeRuns: activeRuns.slice(0, 20),
      pendingApprovals: pendingApprovals.slice(0, 10),
      recentRuns: this.#store.runs.listRecentAll(15),
      recentAudit: this.#audit.listRecent(15),
    };
  }

  async reloadConfig(): Promise<ConfigReloadResult> {
    const result = await this.settings.reload();
    this.updateSettings();
    this.record({
      action: "admin.config.reloaded",
      detail: { ok: result.ok, applied: result.applied, restartRequired: result.restartRequired },
    });
    return result;
  }

  audit(limit: number): unknown[] {
    return this.#audit.listRecent(limit);
  }

  queryAudit(input: AuditQuery): AuditQueryResult {
    return this.#store.audit.query(input);
  }

  usage(day: string): unknown[] {
    return this.#store.usage.listDaily(day);
  }

  queryUsage(input: UsageRangeQuery): UsageRangeResult {
    return this.#store.usage.queryRange(input);
  }

  queryTraces(input: TraceQuery): TraceSummaryPage {
    return this.#store.traces.listSummaries(input);
  }

  getTrace(runId: string): TraceDetail | null {
    return this.#store.traces.get(runId);
  }

  plugins(): AdminPluginHostStatus {
    return this.pluginService.catalog();
  }

  setPluginEnabled(
    pluginId: string,
    enabled: boolean,
    expectedHash?: string,
  ): Promise<ConfigSaveResult & { plugin: AdminPluginStatus }> {
    return this.#pluginMutation(() =>
      this.pluginService.setEnabled(pluginId, enabled, expectedHash),
    );
  }

  savePluginOptions(
    pluginId: string,
    options: Record<string, unknown>,
    expectedHash?: string,
  ): Promise<PluginOptionsSnapshot & ConfigSaveResult> {
    return this.#pluginMutation(() =>
      this.pluginService.saveOptions(pluginId, options, expectedHash),
    );
  }

  installPluginUpload(
    uploadId: string,
    enable: boolean,
    expectedHash?: string,
  ): Promise<PluginActionResult> {
    return this.#pluginMutation(() =>
      this.pluginService.installUpload(uploadId, enable, expectedHash),
    );
  }

  installLocalPlugin(
    path: string,
    enable: boolean,
    expectedHash?: string,
  ): Promise<PluginActionResult> {
    return this.#pluginMutation(() => this.pluginService.installLocal(path, enable, expectedHash));
  }

  reloadPlugin(pluginId: string): Promise<PluginActionResult> {
    return this.#pluginMutation(() => this.pluginService.reload(pluginId));
  }

  rollbackPlugin(pluginId: string): Promise<PluginActionResult> {
    return this.#pluginMutation(() => this.pluginService.rollback(pluginId));
  }

  uninstallPlugin(
    pluginId: string,
    deleteData: boolean,
    expectedHash?: string,
  ): Promise<PluginUninstallResult> {
    return this.#pluginMutation(() =>
      this.pluginService.uninstall(pluginId, deleteData, expectedHash),
    );
  }

  async #pluginMutation<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await this.#withPluginMaintenance(task);
    } catch (error) {
      if (error instanceof MaintenanceBusyError) {
        throw new AdminError(409, "plugin_busy", error.message);
      }
      throw error;
    }
  }

  record(entry: Omit<AuditEntry, "ts" | "actorQq" | "chatKey" | "projectId">): void {
    this.#audit.record({
      ts: Date.now(),
      actorQq: null,
      chatKey: null,
      projectId: null,
      ...entry,
    });
  }
}

function dayKey(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
