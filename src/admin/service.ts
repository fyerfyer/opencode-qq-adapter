import type { PluginActionResult, PluginUninstallResult } from "@opencode-qq/plugin-manager";
import type { Logger } from "pino";
import { isChatProjectId } from "../chat/project.js";
import { ConfigEditor, type ConfigSaveResult, type ConfigSnapshot } from "../config/editor.js";
import type { ConfigReloadResult } from "../config/reload.js";
import {
  type AppConfig,
  type ProjectConfig,
  type TriggersConfig,
  triggersSchema,
  type UserConfig,
} from "../config/schema.js";
import type { ConversationManager } from "../conversation/manager.js";
import type { AuditEntry } from "../domain/audit.js";
import type { AuditTrail } from "../observability/audit.js";
import type { HealthService } from "../observability/health.js";
import {
  type AgentFile,
  AgentFileAdapter,
  type AgentFileSummary,
} from "../opencode/agents/agent-file-adapter.js";
import { OpenCodeReloadBusyError } from "../opencode/errors.js";
import {
  OpenCodeReloadCoordinator,
  type OpenCodeReloadResult,
} from "../opencode/reload-coordinator.js";
import {
  type OpenCodeResourceMutation,
  OpenCodeResourceService,
} from "../opencode/resources/index.js";
import type { PluginHost } from "../plugins/host.js";
import { hourlyLimit, hourlyRequestCount } from "../policy/quota.js";
import type { AgentModel, AgentPort } from "../ports/agent.js";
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
import {
  type AdminPluginHostStatus,
  AdminPluginService,
  type AdminPluginStatus,
  type PluginOptionsSnapshot,
} from "./plugin-service.js";

export type { OpenCodeReloadResult } from "../opencode/reload-coordinator.js";
export type { ConnectionSaveResult, ConnectionsSnapshot } from "./connections.js";
export { AdminError } from "./errors.js";
export type {
  AdminPluginHostStatus,
  AdminPluginStatus,
  PluginOptionsSnapshot,
} from "./plugin-service.js";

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
  /** Test hook for token expiry. */
  now?: () => number;
}

export interface AccessSnapshot {
  users: Array<{ qq: string; hourlyLimit: number | null; hourlyUsage: number } & UserConfig>;
  projects: Array<{ id: string } & ProjectConfig>;
  defaults: { hourlyLimit: number | null };
  configHash: string | null;
  configPath: string | null;
  warnings: string[];
}

export interface TriggersSnapshot {
  triggers: TriggersConfig;
  hash: string;
  path: string;
  warnings: string[];
}

export interface TriggersSaveResult extends TriggersSnapshot {
  backup: string | null;
  applied: string[];
  restartRequired: string[];
  reload: ConfigReloadResult;
}

export class AdminService {
  readonly auth: AdminAuth;
  readonly configEditor: ConfigEditor;
  readonly connectionService: AdminConnectionService;
  readonly pluginService: AdminPluginService;
  readonly agentFiles: AgentFileAdapter;
  readonly openCodeResources: OpenCodeResourceService;
  readonly openCodeReload: OpenCodeReloadCoordinator;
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
    this.agentFiles = new AgentFileAdapter(
      options.promptRoot !== undefined ? { root: options.promptRoot } : {},
    );
    this.openCodeResources = new OpenCodeResourceService(
      options.openCodeConfigDir !== undefined ? { configDir: options.openCodeConfigDir } : {},
    );
    this.openCodeReload = new OpenCodeReloadCoordinator({
      conversations: options.conversations,
      agent: options.agent,
      audit: options.audit,
      logger: options.logger,
    });
  }

  dispose(): void {
    this.openCodeReload.dispose();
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
    const conversations = this.#store.conversations.list();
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
        conversations: conversations.length,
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

  async access(): Promise<AccessSnapshot> {
    let hash: string | null = null;
    let warnings: string[] = [];
    if (this.configEditor.enabled) {
      try {
        const snapshot = await this.configEditor.read();
        hash = snapshot.hash;
        warnings = snapshot.warnings;
      } catch (error) {
        this.#logger.warn({ err: error }, "Admin access view could not read config");
      }
    }
    const now = Date.now();
    return {
      users: Object.entries(this.#config.users).map(([qq, user]) => {
        const actorQq = Number(qq);
        return {
          qq,
          ...user,
          hourlyLimit: hourlyLimit(this.#config, actorQq),
          hourlyUsage: hourlyRequestCount(this.#store, actorQq, now),
        };
      }),
      projects: Object.entries(this.#config.projects)
        .filter(([id]) => !isChatProjectId(id))
        .map(([id, project]) => ({ id, ...project })),
      defaults: { hourlyLimit: this.#config.security.rate_limit.runs_per_hour ?? null },
      configHash: hash,
      configPath: this.#configPath,
      warnings,
    };
  }

  async upsertUser(qq: string, user: UserConfig, expectedHash?: string): Promise<ConfigSaveResult> {
    const result = await this.configEditor.mutate((document) => {
      document.setIn(["users", qq], compactObject(user));
    }, expectedHash);
    this.record({
      action: "admin.config.user.upserted",
      detail: { qq, role: user.role },
    });
    return result;
  }

  async deleteUser(qq: string, expectedHash?: string): Promise<ConfigSaveResult> {
    const result = await this.configEditor.mutate((document) => {
      document.deleteIn(["users", qq]);
    }, expectedHash);
    this.record({ action: "admin.config.user.deleted", detail: { qq } });
    return result;
  }

  async upsertProject(
    id: string,
    project: ProjectConfig,
    expectedHash?: string,
  ): Promise<ConfigSaveResult> {
    if (isChatProjectId(id)) {
      throw new AdminError(400, "chat_project_reserved", "问答模式是内置项目，不能手动编辑。");
    }
    const result = await this.configEditor.mutate((document) => {
      document.setIn(["projects", id], compactObject(project));
    }, expectedHash);
    this.record({
      action: "admin.config.project.upserted",
      detail: { id, path: project.path },
    });
    return result;
  }

  async deleteProject(id: string, expectedHash?: string): Promise<ConfigSaveResult> {
    if (isChatProjectId(id)) {
      throw new AdminError(400, "chat_project_reserved", "问答模式是内置项目，不能删除。");
    }
    const result = await this.configEditor.mutate((document) => {
      document.deleteIn(["projects", id]);
    }, expectedHash);
    this.record({ action: "admin.config.project.deleted", detail: { id } });
    return result;
  }

  async setDefaultProject(
    projectId: string | null,
    expectedHash?: string,
  ): Promise<ConfigSaveResult> {
    if (projectId !== null && isChatProjectId(projectId)) {
      throw new AdminError(400, "chat_project_reserved", "问答模式不能设为默认项目。");
    }
    const result = await this.configEditor.mutate((document) => {
      document.setIn(["default_project"], projectId);
    }, expectedHash);
    this.record({ action: "admin.config.default_project", detail: { projectId } });
    return result;
  }

  readConfig(): Promise<ConfigSnapshot> {
    return this.configEditor.read();
  }

  async triggers(): Promise<TriggersSnapshot> {
    const { snapshot, config } = await this.configEditor.readWithConfig();
    return {
      triggers: config.triggers ?? triggersSchema.parse({}),
      hash: snapshot.hash,
      path: snapshot.path,
      warnings: snapshot.warnings,
    };
  }

  async saveTriggers(triggers: TriggersConfig, expectedHash?: string): Promise<TriggersSaveResult> {
    const normalized = triggersSchema.parse(triggers);
    const result = await this.configEditor.mutate((document) => {
      document.setIn(["triggers"], normalized);
    }, expectedHash);
    this.record({
      action: "admin.triggers.updated",
      detail: {
        group: triggerAuditDetail(normalized.group),
        private: triggerAuditDetail(normalized.private),
        applied: result.applied,
        restartRequired: result.restartRequired,
      },
    });
    return {
      triggers: normalized,
      hash: result.hash,
      path: result.path,
      warnings: result.warnings,
      backup: result.backup,
      applied: result.applied,
      restartRequired: result.restartRequired,
      reload: result.reload,
    };
  }

  async saveConfig(content: string, expectedHash?: string): Promise<ConfigSaveResult> {
    const result = await this.configEditor.save(content, expectedHash);
    this.record({
      action: "admin.config.updated",
      detail: {
        applied: result.applied,
        restartRequired: result.restartRequired,
        backup: result.backup,
      },
    });
    return result;
  }

  async reloadConfig(): Promise<ConfigReloadResult> {
    const result = await this.configEditor.reload();
    this.updateSettings();
    this.record({
      action: "admin.config.reloaded",
      detail: { ok: result.ok, applied: result.applied, restartRequired: result.restartRequired },
    });
    return result;
  }

  async conversationModels(projectId?: string): Promise<AgentModel[]> {
    const directory = this.#projectDirectory(projectId);
    try {
      return await this.#agent.listModels(directory);
    } catch (error) {
      throw new AdminError(
        503,
        "opencode_unavailable",
        `无法读取 OpenCode 模型：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * OpenCode watches the global agents directory and reloads the location when
   * an agent file changes. Writing while a run is active would therefore
   * interrupt it even if we skip the explicit location.reload() call.
   * The maintenance gate keeps the write and the explicit reload atomic.
   */
  #projectDirectory(projectId: string | undefined): string | undefined {
    if (projectId === undefined || projectId.length === 0) return undefined;
    const project = this.#config.projects[projectId];
    if (project === undefined) throw new AdminError(404, "project_not_found", "项目不存在。");
    return project.path;
  }

  async promptsList(): Promise<{ root: string; prompts: AgentFileSummary[] }> {
    return { root: this.agentFiles.root, prompts: await this.agentFiles.list() };
  }

  readPrompt(name: string): Promise<AgentFile> {
    return this.agentFiles.read(name);
  }

  async writePrompt(
    name: string,
    content: string,
    options: { override?: boolean } = {},
  ): Promise<AgentFile & { reload: OpenCodeReloadResult }> {
    return this.#withAgentConfigGate("prompt_saved", async () => {
      const previous = await this.agentFiles.read(name).catch(() => null);
      const file = await this.agentFiles.write(name, content, options);
      const reload = await this.openCodeReload.syncPromptModel(
        name,
        previous?.model ?? null,
        file.model,
        await this.openCodeReload.applyOpenCodeReload("prompt_saved"),
      );
      this.record({
        action: "admin.prompt.saved",
        detail: {
          name,
          override: options.override === true,
          reloaded: reload.ok,
          appliedSessions: reload.appliedSessions ?? 0,
          failedSessions: reload.failedSessions ?? 0,
        },
      });
      return { ...file, reload };
    });
  }

  async setPromptModel(
    name: string,
    model: string | null,
    options: { override?: boolean } = {},
  ): Promise<{
    prompt: AgentFile;
    reload: OpenCodeReloadResult & { warnings: string[] };
  }> {
    return this.#withAgentConfigGate("prompt_model", async () => {
      const previous = await this.agentFiles.read(name).catch(() => null);
      const prompt = await this.agentFiles.setModel(name, model, options);
      const result = await this.openCodeReload.syncPromptModel(
        name,
        previous?.model ?? null,
        prompt.model,
        await this.openCodeReload.applyOpenCodeReload("prompt_model"),
      );
      const reload = { ...result, warnings: result.warnings ?? [] };
      this.record({
        action: "admin.prompt.model",
        detail: {
          name,
          agent: promptAgentId(name),
          model,
          reloaded: reload.ok,
          appliedSessions: reload.appliedSessions ?? 0,
          failedSessions: reload.failedSessions ?? 0,
        },
      });
      return { prompt, reload };
    });
  }

  async promptBackups(
    name: string,
  ): Promise<Array<{ name: string; size: number; updatedAt: number }>> {
    return this.agentFiles.backups(name);
  }

  readPromptBackup(name: string, backup: string): Promise<string> {
    return this.agentFiles.readBackup(name, backup);
  }

  async restorePromptBackup(
    name: string,
    backup: string,
    options: { override?: boolean } = {},
  ): Promise<AgentFile & { reload: OpenCodeReloadResult }> {
    return this.#withAgentConfigGate("prompt_restored", async () => {
      const previous = await this.agentFiles.read(name).catch(() => null);
      const file = await this.agentFiles.restoreBackup(name, backup, options);
      const reload = await this.openCodeReload.syncPromptModel(
        name,
        previous?.model ?? null,
        file.model,
        await this.openCodeReload.applyOpenCodeReload("prompt_restored"),
      );
      this.record({
        action: "admin.prompt.restored",
        detail: {
          name,
          backup,
          override: options.override === true,
          reloaded: reload.ok,
          appliedSessions: reload.appliedSessions ?? 0,
          failedSessions: reload.failedSessions ?? 0,
        },
      });
      return { ...file, reload };
    });
  }

  async #withAgentConfigGate<T>(reason: string, work: () => Promise<T>): Promise<T> {
    try {
      return await this.openCodeReload.withAgentConfigGate(reason, work);
    } catch (error) {
      if (error instanceof OpenCodeReloadBusyError) {
        throw new AdminError(409, "agent_config_busy", error.message);
      }
      throw error;
    }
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

  async saveOpenCodeMcpServer(
    name: string,
    config: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.openCodeResources.saveMcpServer(name, config, expectedHash);
    return this.#finishOpenCodeResourceMutation("admin.opencode.mcp.saved", { name }, result);
  }

  async deleteOpenCodeMcpServer(
    name: string,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.openCodeResources.deleteMcpServer(name, expectedHash);
    return this.#finishOpenCodeResourceMutation("admin.opencode.mcp.deleted", { name }, result);
  }

  async importOpenCodeMcpServers(
    servers: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.openCodeResources.importMcpServers(servers, expectedHash);
    return this.#finishOpenCodeResourceMutation(
      "admin.opencode.mcp.imported",
      { count: Object.keys(result.resources.servers).length },
      result,
    );
  }

  async saveOpenCodeSkillSources(
    sources: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.openCodeResources.saveSkillSources(sources, expectedHash);
    return this.#finishOpenCodeResourceMutation(
      "admin.opencode.skills.sources_saved",
      { count: result.resources.skills.sources.length },
      result,
    );
  }

  async createOpenCodeSkill(
    id: string,
    content: string,
    overwrite?: boolean,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.openCodeResources.createSkill(id, content, {
      ...(overwrite !== undefined ? { overwrite } : {}),
    });
    return this.#finishOpenCodeResourceMutation("admin.opencode.skill.created", { id }, result);
  }

  async updateOpenCodeSkill(
    id: string,
    content: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.openCodeResources.updateSkill(id, content);
    return this.#finishOpenCodeResourceMutation("admin.opencode.skill.updated", { id }, result);
  }

  async setOpenCodeSkillEnabled(
    id: string,
    enabled: boolean,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.openCodeResources.setSkillEnabled(id, enabled);
    return this.#finishOpenCodeResourceMutation(
      "admin.opencode.skill.toggled",
      { id, enabled },
      result,
    );
  }

  async deleteOpenCodeSkill(
    id: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.openCodeResources.deleteSkill(id);
    return this.#finishOpenCodeResourceMutation("admin.opencode.skill.deleted", { id }, result);
  }

  async #finishOpenCodeResourceMutation(
    action: string,
    detail: Record<string, unknown>,
    result: OpenCodeResourceMutation,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const reload = await this.openCodeReload.reloadOpenCode();
    this.record({
      action,
      detail: {
        ...detail,
        backup: result.backup,
        reloaded: reload.ok,
        deferred: reload.deferred ?? false,
        ...(reload.error !== undefined ? { reloadError: reload.error } : {}),
      },
    });
    return { ...result, reload };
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

function compactObject<T extends object>(value: T): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as Record<string, unknown>;
}

function promptAgentId(name: string): string {
  return name.endsWith(".md") ? name.slice(0, -3) : name;
}

function triggerAuditDetail(scope: TriggersConfig["group"]): Record<string, unknown> {
  return {
    mention: scope.mention,
    reply_to_bot: scope.reply_to_bot,
    keywords: scope.keywords.length,
    cooldown_ms: scope.cooldown_ms,
    max_per_hour: scope.max_per_hour,
  };
}

function dayKey(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
