import { resolve } from "node:path";
import { resolveOpenCodeConfigDir } from "../paths.js";
import { OpenCodeConfigFileStore } from "./config-file.js";
import { OpenCodeMcpAdapter } from "./mcp-adapter.js";
import { OpenCodeSkillAdapter, type OpenCodeSkillInfo } from "./skill-adapter.js";

export interface OpenCodeResourcesSnapshot {
  configDir: string;
  configFile: string;
  hash: string;
  servers: Record<string, Record<string, unknown>>;
  skills: {
    managedDir: string;
    sources: string[];
    installed: OpenCodeSkillInfo[];
  };
}

export interface OpenCodeResourceMutation {
  resources: OpenCodeResourcesSnapshot;
  backup: string | null;
}

export interface OpenCodeResourceServiceOptions {
  /** Override for tests; defaults to OPENCODE_CONFIG_DIR or ~/.config/opencode. */
  configDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Composes the OpenCode `opencode.json(c)` and managed skills adapters behind
 * the resource snapshot/mutation API used by the admin layer. It never starts
 * MCP servers or imports skills: it only validates, backs up and atomically
 * edits configuration files.
 */
export class OpenCodeResourceService {
  readonly #configDir: string;
  readonly #configFile: OpenCodeConfigFileStore;
  readonly #mcp: OpenCodeMcpAdapter;
  readonly #skill: OpenCodeSkillAdapter;

  constructor(options: OpenCodeResourceServiceOptions = {}) {
    this.#configDir = resolve(
      resolveOpenCodeConfigDir({
        env: options.env ?? process.env,
        ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
      }),
    );
    this.#configFile = new OpenCodeConfigFileStore(this.#configDir);
    this.#mcp = new OpenCodeMcpAdapter(this.#configFile);
    this.#skill = new OpenCodeSkillAdapter(this.#configDir, this.#configFile);
  }

  get configDir(): string {
    return this.#configDir;
  }

  async snapshot(): Promise<OpenCodeResourcesSnapshot> {
    const loaded = await this.#configFile.load();
    const servers = this.#mcp.readServers(loaded.json);
    const sources = this.#skill.readSources(loaded.json);
    const installed = await this.#skill.listInstalled();
    return {
      configDir: this.#configDir,
      configFile: loaded.configFile,
      hash: loaded.hash,
      servers,
      skills: { managedDir: this.#skill.managedDir, sources, installed },
    };
  }

  async saveMcpServer(
    name: string,
    config: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation> {
    const { backup } = await this.#mcp.save(name, config, expectedHash);
    return this.#mutation(backup);
  }

  async deleteMcpServer(name: string, expectedHash?: string): Promise<OpenCodeResourceMutation> {
    const { backup } = await this.#mcp.delete(name, expectedHash);
    return this.#mutation(backup);
  }

  async importMcpServers(
    servers: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation> {
    const { backup } = await this.#mcp.import(servers, expectedHash);
    return this.#mutation(backup);
  }

  async saveSkillSources(
    sources: unknown,
    expectedHash?: string,
  ): Promise<OpenCodeResourceMutation> {
    const { backup } = await this.#skill.saveSources(sources, expectedHash);
    return this.#mutation(backup);
  }

  async createSkill(
    id: string,
    content: string,
    options: { overwrite?: boolean } = {},
  ): Promise<OpenCodeResourceMutation> {
    const { backup } = await this.#skill.create(id, content, options);
    return this.#mutation(backup);
  }

  async updateSkill(id: string, content: string): Promise<OpenCodeResourceMutation> {
    const { backup } = await this.#skill.update(id, content);
    return this.#mutation(backup);
  }

  async setSkillEnabled(id: string, enabled: boolean): Promise<OpenCodeResourceMutation> {
    const { backup } = await this.#skill.setEnabled(id, enabled);
    return this.#mutation(backup);
  }

  async deleteSkill(id: string): Promise<OpenCodeResourceMutation> {
    const { backup } = await this.#skill.delete(id);
    return this.#mutation(backup);
  }

  async #mutation(backup: string | null): Promise<OpenCodeResourceMutation> {
    return { resources: await this.snapshot(), backup };
  }
}
