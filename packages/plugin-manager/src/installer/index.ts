import { toInstallError } from "../helpers.js";
import type { PluginActionResult, PluginPackagePreview, PluginUninstallResult } from "../types.js";
import { installLocal, installUpload, previewLocal, previewUpload } from "./operations/install.js";
import { reload } from "./operations/reload.js";
import { rollback } from "./operations/rollback.js";
import { uninstall } from "./operations/uninstall.js";
import { InstallerRuntime, type PluginInstallerOptions } from "./runtime.js";

export type { PluginInstallerOptions } from "./runtime.js";

/**
 * Installs, updates and removes plugins that are managed under
 * `<plugins_dir>/.managed/<id>` while keeping plugin data untouched.
 *
 * All mutating operations are serialized so two concurrent admin requests
 * cannot swap the same plugin directory or YAML entry at the same time.
 */
export class PluginInstaller {
  readonly #runtime: InstallerRuntime;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: PluginInstallerOptions) {
    this.#runtime = new InstallerRuntime(options);
  }

  async previewUpload(input: { buffer: Buffer; filename: string }): Promise<PluginPackagePreview> {
    return this.#enqueue(() => this.#guard(() => previewUpload(this.#runtime, input)));
  }

  async installUpload(
    uploadId: string,
    enable: boolean,
    expectedHash?: string,
  ): Promise<PluginActionResult> {
    return this.#enqueue(() =>
      this.#guard(() => installUpload(this.#runtime, uploadId, enable, expectedHash)),
    );
  }

  async previewLocal(path: string): Promise<PluginPackagePreview> {
    return this.#guard(() => previewLocal(this.#runtime, path));
  }

  async installLocal(
    path: string,
    enable: boolean,
    expectedHash?: string,
  ): Promise<PluginActionResult> {
    return this.#enqueue(() =>
      this.#guard(() => installLocal(this.#runtime, path, enable, expectedHash)),
    );
  }

  async uninstall(
    id: string,
    deleteData: boolean,
    expectedHash?: string,
  ): Promise<PluginUninstallResult> {
    return this.#enqueue(() =>
      this.#guard(() => uninstall(this.#runtime, id, deleteData, expectedHash)),
    );
  }

  async rollback(id: string): Promise<PluginActionResult> {
    return this.#enqueue(() => this.#guard(() => rollback(this.#runtime, id)));
  }

  async reload(id: string): Promise<PluginActionResult> {
    return this.#enqueue(() => this.#guard(() => reload(this.#runtime, id)));
  }

  isManaged(id: string): boolean {
    return this.#runtime.isManaged(id);
  }

  managedPath(id: string): string {
    return this.#runtime.managedPath(id);
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #guard<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (error) {
      throw toInstallError(error);
    }
  }
}
