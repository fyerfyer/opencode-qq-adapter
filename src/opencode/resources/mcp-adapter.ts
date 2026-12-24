import { isRecord, type OpenCodeConfigFileStore } from "./config-file.js";
import { OpenCodeResourceError } from "./errors.js";
import {
  parseMcpServer,
  parseMcpServerMap,
  validateMcpName,
  validateSecretsInServers,
} from "./mcp-schema.js";

/** Reads and edits `mcp.servers` in OpenCode's `opencode.json(c)`. */
export class OpenCodeMcpAdapter {
  readonly #configFile: OpenCodeConfigFileStore;

  constructor(configFile: OpenCodeConfigFileStore) {
    this.#configFile = configFile;
  }

  readServers(json: Record<string, unknown>): Record<string, Record<string, unknown>> {
    const mcp = json.mcp;
    if (mcp === undefined) return {};
    if (!isRecord(mcp)) {
      throw new OpenCodeResourceError("opencode_config_invalid", "OpenCode 配置 mcp 必须是对象。");
    }
    const servers = mcp.servers;
    if (servers === undefined) return {};
    if (!isRecord(servers)) {
      throw new OpenCodeResourceError(
        "opencode_config_invalid",
        "OpenCode 配置 mcp.servers 必须是对象。",
      );
    }
    const result: Record<string, Record<string, unknown>> = {};
    for (const [name, value] of Object.entries(servers)) {
      if (!isRecord(value)) {
        throw new OpenCodeResourceError(
          "opencode_config_invalid",
          `mcp.servers.${name} 必须是对象。`,
        );
      }
      result[name] = value;
    }
    return result;
  }

  async save(
    name: string,
    config: unknown,
    expectedHash?: string,
  ): Promise<{ backup: string | null }> {
    validateMcpName(name);
    const parsed = parseMcpServer(config);
    const loaded = await this.#configFile.load();
    this.#configFile.assertHash(loaded, expectedHash);
    const updated = this.#configFile.applyEdit(loaded, ["mcp", "servers", name], parsed);
    return this.#configFile.write(loaded, updated.text);
  }

  async delete(name: string, expectedHash?: string): Promise<{ backup: string | null }> {
    validateMcpName(name);
    const loaded = await this.#configFile.load();
    this.#configFile.assertHash(loaded, expectedHash);
    const servers = this.readServers(loaded.json);
    if (!Object.hasOwn(servers, name)) {
      throw new OpenCodeResourceError("mcp_not_found", `MCP 服务器不存在：${name}`);
    }
    const updated = this.#configFile.applyEdit(loaded, ["mcp", "servers", name], undefined);
    return this.#configFile.write(loaded, updated.text);
  }

  async import(servers: unknown, expectedHash?: string): Promise<{ backup: string | null }> {
    const parsed = parseMcpServerMap(servers);
    const loaded = await this.#configFile.load();
    this.#configFile.assertHash(loaded, expectedHash);
    if (Object.keys(parsed).length === 0) {
      throw new OpenCodeResourceError("invalid_request", "导入的 MCP servers 不能为空。");
    }
    for (const name of Object.keys(parsed)) validateMcpName(name);
    const wouldBe = {
      ...this.readServers(loaded.json),
      ...parsed,
    };
    validateSecretsInServers(wouldBe);
    const updated = this.#configFile.applyEdit(loaded, ["mcp", "servers"], wouldBe);
    return this.#configFile.write(loaded, updated.text);
  }
}
