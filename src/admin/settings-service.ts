import { isChatProjectId } from "../chat/project.js";
import type { ConfigEditor, ConfigSaveResult, ConfigSnapshot } from "../config/editor.js";
import type { ConfigReloadResult } from "../config/reload.js";
import {
  type AppConfig,
  type ProjectConfig,
  type TriggersConfig,
  triggersSchema,
  type UserConfig,
} from "../config/schema.js";
import type { AuditEntry } from "../domain/audit.js";
import type { AuditTrail } from "../observability/audit.js";
import { hourlyLimit, hourlyRequestCount } from "../policy/quota.js";
import type { AgentPort, AgentSummary } from "../ports/agent.js";
import type { StorePort } from "../ports/store.js";
import { AdminError } from "./errors.js";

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

export interface AdminSettingsServiceOptions {
  config: AppConfig;
  configPath: string | null;
  configEditor: ConfigEditor;
  store: StorePort;
  agent: AgentPort;
  audit: AuditTrail;
}

/** Admin settings operations: access snapshots, users/projects, triggers, and YAML config editing. */
export class AdminSettingsService {
  readonly configEditor: ConfigEditor;
  readonly #config: AppConfig;
  readonly #configPath: string | null;
  readonly #store: StorePort;
  readonly #agent: AgentPort;
  readonly #audit: AuditTrail;

  constructor(options: AdminSettingsServiceOptions) {
    this.#config = options.config;
    this.#configPath = options.configPath;
    this.configEditor = options.configEditor;
    this.#store = options.store;
    this.#agent = options.agent;
    this.#audit = options.audit;
  }

  get configPath(): string | null {
    return this.#configPath;
  }

  async access(): Promise<AccessSnapshot> {
    let hash: string | null = null;
    let warnings: string[] = [];
    if (this.configEditor.enabled) {
      const snapshot = await this.configEditor.read();
      hash = snapshot.hash;
      warnings = snapshot.warnings;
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
    this.#record({
      action: "admin.config.user.upserted",
      detail: { qq, role: user.role },
    });
    return result;
  }

  async deleteUser(qq: string, expectedHash?: string): Promise<ConfigSaveResult> {
    const result = await this.configEditor.mutate((document) => {
      document.deleteIn(["users", qq]);
    }, expectedHash);
    this.#record({ action: "admin.config.user.deleted", detail: { qq } });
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
    const agentId = project.agent ?? null;
    if (agentId !== null) {
      await this.#assertProjectAgent(project.path, agentId);
    }
    const result = await this.configEditor.mutate((document) => {
      document.setIn(["projects", id], compactObject(project));
    }, expectedHash);
    this.#record({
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
    this.#record({ action: "admin.config.project.deleted", detail: { id } });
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
    this.#record({ action: "admin.config.default_project", detail: { projectId } });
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
    this.#record({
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
    this.#record({
      action: "admin.config.updated",
      detail: {
        applied: result.applied,
        restartRequired: result.restartRequired,
        backup: result.backup,
      },
    });
    return result;
  }

  reload(): Promise<ConfigReloadResult> {
    return this.configEditor.reload();
  }

  async #assertProjectAgent(directory: string, agentId: string): Promise<void> {
    let agents: AgentSummary[];
    try {
      agents = await this.#agent.listAgents(directory);
    } catch (error) {
      throw new AdminError(
        503,
        "opencode_unavailable",
        `无法读取 OpenCode Agent 列表：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const visible = agents.some(
      (entry) => entry.id === agentId && entry.mode !== "subagent" && !entry.hidden,
    );
    if (!visible) {
      throw new AdminError(
        400,
        "invalid_agent",
        `Agent '${agentId}' 不存在或不可用于此项目；请选择 OpenCode 实时返回的 primary Agent，或留空继承默认。`,
      );
    }
  }

  #record(entry: Omit<AuditEntry, "ts" | "actorQq" | "chatKey" | "projectId">): void {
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

function triggerAuditDetail(scope: TriggersConfig["group"]): Record<string, unknown> {
  return {
    mention: scope.mention,
    reply_to_bot: scope.reply_to_bot,
    keywords: scope.keywords.length,
    cooldown_ms: scope.cooldown_ms,
    max_per_hour: scope.max_per_hour,
  };
}
