import type {
  PluginManagerConfigEditor,
  PluginManagerConfigSaveResult,
  PluginManagerLogger,
} from "./types.js";

/** YAML transaction adapter for plugin config edits. */
export class PluginConfigTransactions {
  readonly #configEditor: PluginManagerConfigEditor;
  readonly #configPath: string | null;
  readonly #logger: PluginManagerLogger;

  constructor(options: {
    configEditor: PluginManagerConfigEditor;
    configPath: string | null;
    logger: PluginManagerLogger;
  }) {
    this.#configEditor = options.configEditor;
    this.#configPath = options.configPath;
    this.#logger = options.logger;
  }

  async snapshot(): Promise<{ hash: string | null; path: string | null }> {
    if (!this.#configEditor.enabled) {
      return { hash: null, path: this.#configPath };
    }
    try {
      const snapshot = await this.#configEditor.read();
      return { hash: snapshot.hash, path: snapshot.path };
    } catch (error) {
      this.#logger.warn({ err: error }, "Unable to read config while previewing a plugin");
      return { hash: null, path: this.#configPath };
    }
  }

  async writeManagedEntry(
    id: string,
    path: string,
    enable: boolean,
    expectedHash?: string,
  ): Promise<PluginManagerConfigSaveResult> {
    return this.#configEditor.mutate((document) => {
      if (document.get("plugins") === null || document.get("plugins") === undefined) {
        document.set("plugins", document.createNode({}));
      }
      document.setIn(["plugins", id, "path"], path);
      document.setIn(["plugins", id, "enabled"], enable);
      document.deleteIn(["plugins", id, "package"]);
    }, expectedHash);
  }

  async deleteEntry(id: string, expectedHash?: string): Promise<PluginManagerConfigSaveResult> {
    return this.#configEditor.mutate((document) => {
      document.deleteIn(["plugins", id]);
    }, expectedHash);
  }
}
