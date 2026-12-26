import type { Logger } from "pino";
import type { AppConfig } from "../config/schema.js";
import type { ConversationManager } from "../conversation/manager.js";
import type { AuditEntry } from "../domain/audit.js";
import type { AuditTrail } from "../observability/audit.js";
import {
  type AgentFile,
  AgentFileAdapter,
  type AgentFileSummary,
} from "../opencode/agents/agent-file-adapter.js";
import { OpenCodeReloadBusyError } from "../opencode/errors.js";
import { resolveOpenCodeConfigDir } from "../opencode/paths.js";
import {
  OpenCodeReloadCoordinator,
  type OpenCodeReloadResult,
} from "../opencode/reload-coordinator.js";
import {
  type OpenCodeResourceMutation,
  OpenCodeResourceService,
  type OpenCodeResourcesSnapshot,
} from "../opencode/resources/index.js";
import type { AgentModel, AgentPort, AgentSummary } from "../ports/agent.js";
import { AdminError } from "./errors.js";

export interface AdminOpenCodeServiceOptions {
  config: AppConfig;
  agent: AgentPort;
  conversations: ConversationManager;
  audit: AuditTrail;
  logger: Logger;
  promptRoot?: string;
  /** Override the OpenCode profile root used by MCP/Skills management. */
  openCodeConfigDir?: string;
}

/**
 * Admin orchestration for OpenCode resources: profile-scoped agent files,
 * MCP/Skills config adapters, live agent/model catalogs and reload gating.
 */
export class AdminOpenCodeService {
  readonly configDir: string;
  readonly agentFiles: AgentFileAdapter;
  readonly resources: OpenCodeResourceService;
  readonly reload: OpenCodeReloadCoordinator;
  readonly #config: AppConfig;
  readonly #agent: AgentPort;
  readonly #audit: AuditTrail;

  constructor(options: AdminOpenCodeServiceOptions) {
    this.#config = options.config;
    this.#agent = options.agent;
    this.#audit = options.audit;
    this.configDir =
      options.openCodeConfigDir ??
      resolveOpenCodeConfigDir({ configDir: options.config.opencode.config_dir });
    this.agentFiles = new AgentFileAdapter(
      options.promptRoot !== undefined
        ? { root: options.promptRoot }
        : { configDir: this.configDir },
    );
    this.resources = new OpenCodeResourceService({ configDir: this.configDir });
    this.reload = new OpenCodeReloadCoordinator({
      conversations: options.conversations,
      agent: options.agent,
      audit: options.audit,
      logger: options.logger,
    });
  }

  dispose(): void {
    this.reload.dispose();
  }

  get root(): string {
    return this.agentFiles.root;
  }

  async listModels(projectId?: string): Promise<AgentModel[]> {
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

  async listAgents(projectId?: string): Promise<AgentSummary[]> {
    const directory = this.#projectDirectory(projectId);
    try {
      return await this.#agent.listAgents(directory);
    } catch (error) {
      throw new AdminError(
        503,
        "opencode_unavailable",
        `无法读取 OpenCode Agent 列表：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async promptsList(): Promise<{ root: string; configDir: string; prompts: AgentFileSummary[] }> {
    return {
      root: this.agentFiles.root,
      configDir: this.configDir,
      prompts: await this.agentFiles.list(),
    };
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
      const reload = await this.reload.syncPromptModel(
        name,
        previous?.model ?? null,
        file.model,
        await this.reload.applyOpenCodeReload("prompt_saved"),
      );
      this.#record({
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
      const result = await this.reload.syncPromptModel(
        name,
        previous?.model ?? null,
        prompt.model,
        await this.reload.applyOpenCodeReload("prompt_model"),
      );
      const reload = { ...result, warnings: result.warnings ?? [] };
      this.#record({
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

  async deletePrompt(
    name: string,
    options: { override?: boolean } = {},
  ): Promise<{ name: string; backup: string | null; reload: OpenCodeReloadResult }> {
    return this.#withAgentConfigGate("prompt_deleted", async () => {
      const deleted = await this.agentFiles.delete(name, options);
      const reload = await this.reload.applyOpenCodeReload("prompt_deleted");
      this.#record({
        action: "admin.prompt.deleted",
        detail: {
          name,
          override: options.override === true,
          backup: deleted.backup,
          reloaded: reload.ok,
        },
      });
      return { ...deleted, reload };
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
      const reload = await this.reload.syncPromptModel(
        name,
        previous?.model ?? null,
        file.model,
        await this.reload.applyOpenCodeReload("prompt_restored"),
      );
      this.#record({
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

  reloadOpenCode(): Promise<OpenCodeReloadResult> {
    return this.reload.reloadOpenCode();
  }

  snapshot(): Promise<OpenCodeResourcesSnapshot> {
    return this.resources.snapshot();
  }

  async saveMcpServer(
    name: string,
    config: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.resources.saveMcpServer(name, config, expectedHash);
    return this.#finishResourceMutation("admin.opencode.mcp.saved", { name }, result);
  }

  async deleteMcpServer(
    name: string,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.resources.deleteMcpServer(name, expectedHash);
    return this.#finishResourceMutation("admin.opencode.mcp.deleted", { name }, result);
  }

  async importMcpServers(
    servers: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.resources.importMcpServers(servers, expectedHash);
    return this.#finishResourceMutation(
      "admin.opencode.mcp.imported",
      { count: Object.keys(result.resources.servers).length },
      result,
    );
  }

  async saveSkillSources(
    sources: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.resources.saveSkillSources(sources, expectedHash);
    return this.#finishResourceMutation(
      "admin.opencode.skills.sources_saved",
      { count: result.resources.skills.sources.length },
      result,
    );
  }

  async createSkill(
    id: string,
    content: string,
    overwrite?: boolean,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.resources.createSkill(id, content, {
      ...(overwrite !== undefined ? { overwrite } : {}),
    });
    return this.#finishResourceMutation("admin.opencode.skill.created", { id }, result);
  }

  async updateSkill(
    id: string,
    content: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.resources.updateSkill(id, content);
    return this.#finishResourceMutation("admin.opencode.skill.updated", { id }, result);
  }

  async setSkillEnabled(
    id: string,
    enabled: boolean,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.resources.setSkillEnabled(id, enabled);
    return this.#finishResourceMutation("admin.opencode.skill.toggled", { id, enabled }, result);
  }

  async deleteSkill(
    id: string,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const result = await this.resources.deleteSkill(id);
    return this.#finishResourceMutation("admin.opencode.skill.deleted", { id }, result);
  }

  #projectDirectory(projectId: string | undefined): string | undefined {
    if (projectId === undefined || projectId.length === 0) return undefined;
    const project = this.#config.projects[projectId];
    if (project === undefined) throw new AdminError(404, "project_not_found", "项目不存在。");
    return project.path;
  }

  async #withAgentConfigGate<T>(reason: string, work: () => Promise<T>): Promise<T> {
    try {
      return await this.reload.withAgentConfigGate(reason, work);
    } catch (error) {
      if (error instanceof OpenCodeReloadBusyError) {
        throw new AdminError(409, "agent_config_busy", error.message);
      }
      throw error;
    }
  }

  async #finishResourceMutation(
    action: string,
    detail: Record<string, unknown>,
    result: OpenCodeResourceMutation,
  ): Promise<OpenCodeResourceMutation & { reload: OpenCodeReloadResult }> {
    const reload = await this.reload.reloadOpenCode();
    this.#record({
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

function promptAgentId(name: string): string {
  return name.endsWith(".md") ? name.slice(0, -3) : name;
}
