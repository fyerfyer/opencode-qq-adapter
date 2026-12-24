import { CHAT_PROJECT_ID, isChatProjectId } from "../chat/project.js";
import type { AppConfig, ProjectConfig, UserConfig } from "../config/schema.js";
import type { IncomingMessage } from "../domain/message.js";

export type DenyReason =
  | "unknown_user"
  | "group_not_allowed"
  | "group_disabled"
  | "group_user_not_allowed"
  | "project_not_allowed"
  | "project_not_found"
  | "hidden_project"
  | "default_project_missing";

export interface AccessDecision {
  allowed: boolean;
  actor: UserConfig | null;
  reason: DenyReason | null;
}

export interface ProjectEntry {
  id: string;
  project: ProjectConfig;
}

export interface ProjectOptions {
  /** Plugin-internal projects are only reachable through plugin session actions. */
  includeHidden?: boolean;
}

/**
 * Minimal user-centric authorization: who may use the bot and which targets
 * they can talk to. Tool/command/file permissions live in OpenCode agents.
 * Optional `groups` restricts which groups and members may use the bot.
 */
export class PolicyEngine {
  readonly #config: AppConfig;

  constructor(config: AppConfig) {
    this.#config = config;
  }

  get config(): AppConfig {
    return this.#config;
  }

  actor(qq: number): UserConfig | null {
    return this.#config.users[String(qq)] ?? null;
  }

  authorize(message: IncomingMessage): AccessDecision {
    const actor = this.actor(message.userId);
    if (actor === null) {
      return { allowed: false, actor: null, reason: "unknown_user" };
    }
    if (message.chat.type === "group" && message.chat.groupId !== undefined) {
      const groupId = String(message.chat.groupId);
      const configured = Object.keys(this.#config.groups).length > 0;
      if (configured) {
        const group = this.#config.groups[groupId];
        if (group === undefined) {
          return { allowed: false, actor, reason: "group_not_allowed" };
        }
        if (!group.enabled) {
          return { allowed: false, actor, reason: "group_disabled" };
        }
        if (
          !group.allowed_users.includes("*") &&
          !group.allowed_users.includes(String(message.userId))
        ) {
          return { allowed: false, actor, reason: "group_user_not_allowed" };
        }
      }
    }
    return { allowed: true, actor, reason: null };
  }

  availableProjects(actor: UserConfig, options: ProjectOptions = {}): ProjectEntry[] {
    return Object.entries(this.#config.projects)
      .filter(([, project]) => options.includeHidden === true || !project.hidden)
      .filter(([id]) => matchesAny(actor.projects, id))
      .map(([id, project]) => ({ id, project }));
  }

  projectEntries(actor: UserConfig, options: ProjectOptions = {}): ProjectEntry[] {
    return this.availableProjects(actor, options);
  }

  /** The built-in project-less Q&A target, when enabled. */
  chatEntry(): ProjectEntry | null {
    if (!this.#config.chat.enabled) return null;
    const project = this.#config.projects[CHAT_PROJECT_ID];
    return project === undefined ? null : { id: CHAT_PROJECT_ID, project };
  }

  canUseProject(
    actor: UserConfig,
    projectId: string,
    options: ProjectOptions = {},
  ): { allowed: boolean; project: ProjectConfig | null; reason: DenyReason | null } {
    if (isChatProjectId(projectId)) {
      const chat = this.chatEntry();
      return chat === null
        ? { allowed: false, project: null, reason: "project_not_found" }
        : { allowed: true, project: chat.project, reason: null };
    }
    const project = Object.hasOwn(this.#config.projects, projectId)
      ? this.#config.projects[projectId]
      : undefined;
    if (project === undefined) {
      return { allowed: false, project: null, reason: "project_not_found" };
    }
    if (project.hidden) {
      if (options.includeHidden === true) {
        return { allowed: true, project, reason: null };
      }
      return { allowed: false, project: null, reason: "hidden_project" };
    }
    if (!matchesAny(actor.projects, projectId)) {
      return { allowed: false, project: null, reason: "project_not_allowed" };
    }
    return { allowed: true, project, reason: null };
  }

  defaultProject(actor: UserConfig): ProjectEntry | null {
    const entries = this.availableProjects(actor);
    if (entries.length === 0) return this.chatEntry();
    const preferred = this.#config.default_project;
    if (preferred !== null && preferred !== undefined) {
      const found = entries.find((entry) => entry.id === preferred);
      if (found !== undefined) return found;
    }
    if (entries.length === 1) {
      return entries[0] ?? null;
    }
    return null;
  }

  isGroupMentionRequired(): boolean {
    return this.#config.security.require_mention_in_group;
  }
}

function matchesAny(patterns: readonly string[], value: string): boolean {
  return patterns.includes("*") || patterns.includes(value);
}
