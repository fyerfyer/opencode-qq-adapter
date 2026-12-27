import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig } from "../config/schema.js";
import type { OneBotStatus } from "../ports/onebot.js";

export const DEFAULT_NAPCAT_WEBUI_URL = "http://127.0.0.1:6099";

export interface NapCatLoginFileSystem {
  readFile(path: string): Promise<Buffer>;
  stat(path: string): Promise<{ mtimeMs: number; size: number }>;
}

export interface NapCatLoginSnapshot {
  configured: boolean;
  configuredReason: string | null;
  webuiUrl: string | null;
  tokenAvailable: boolean;
  loginOk: boolean | null;
  online: boolean | null;
  connected: boolean;
  selfId: number | null;
  qrcodeAvailable: boolean;
  qrcodeVersion: string | null;
  qrcodeUpdatedAt: number | null;
}

export interface NapCatQrcode {
  data: Buffer;
  version: string;
  updatedAt: number;
}

export interface NapCatLoginOptions {
  config: Pick<AppConfig, "napcat">;
  /** Narrow OneBot status callback; defaults to an offline/disconnected state. */
  onebotStatus?: () => Pick<OneBotStatus, "connected" | "loginOk" | "online" | "selfId">;
  fs?: NapCatLoginFileSystem;
}

const defaultFs: NapCatLoginFileSystem = {
  readFile: (path) => fsReadFile(path),
  async stat(path) {
    const info = await fsStat(path);
    return { mtimeMs: info.mtimeMs, size: info.size };
  },
};

const defaultOnebotStatus = (): Pick<
  OneBotStatus,
  "connected" | "loginOk" | "online" | "selfId"
> => ({
  connected: false,
  loginOk: null,
  online: null,
  selfId: null,
});

/**
 * Read-only view of NapCat's local login state: webui.json token, cache/qrcode.png
 * and the live OneBot connection status. Missing files or malformed JSON are
 * normal "not ready yet" states, never 500s. The token is returned only through
 * the authenticated admin snapshot; this service never logs or audits it.
 */
export class NapCatLoginService {
  readonly #config: Pick<AppConfig, "napcat">;
  readonly #onebotStatus: () => Pick<OneBotStatus, "connected" | "loginOk" | "online" | "selfId">;
  readonly #fs: NapCatLoginFileSystem;

  constructor(options: NapCatLoginOptions) {
    this.#config = options.config;
    this.#onebotStatus = options.onebotStatus ?? defaultOnebotStatus;
    this.#fs = options.fs ?? defaultFs;
  }

  async snapshot(): Promise<NapCatLoginSnapshot> {
    const status = this.#onebotStatus();
    const dataDir = this.#config.napcat.data_dir;
    const base = {
      loginOk: status.loginOk,
      online: status.online,
      connected: status.connected,
      selfId: status.selfId,
    };
    if (dataDir === null) {
      return {
        configured: false,
        configuredReason: "data_dir_not_configured",
        webuiUrl: null,
        tokenAvailable: false,
        ...base,
        qrcodeAvailable: false,
        qrcodeVersion: null,
        qrcodeUpdatedAt: null,
      };
    }

    const [token, qrcode] = await Promise.all([
      this.#readToken(dataDir),
      this.#statQrcode(dataDir),
    ]);
    return {
      configured: true,
      configuredReason: null,
      webuiUrl:
        token === null
          ? null
          : buildWebuiUrl(this.#config.napcat.webui_url ?? DEFAULT_NAPCAT_WEBUI_URL, token),
      tokenAvailable: token !== null,
      ...base,
      qrcodeAvailable: qrcode !== null,
      qrcodeVersion: qrcode?.version ?? null,
      qrcodeUpdatedAt: qrcode?.updatedAt ?? null,
    };
  }

  async readQrcode(): Promise<NapCatQrcode | null> {
    const dataDir = this.#config.napcat.data_dir;
    if (dataDir === null) return null;
    const path = qrcodePath(dataDir);
    try {
      const info = await this.#fs.stat(path);
      const data = await this.#fs.readFile(path);
      return { data, version: versionFor(info), updatedAt: info.mtimeMs };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async #readToken(dataDir: string): Promise<string | null> {
    const path = join(dataDir, "config", "webui.json");
    let source: string;
    try {
      source = (await this.#fs.readFile(path)).toString("utf8");
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      return null;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const token = (parsed as { token?: unknown }).token;
    if (typeof token !== "string" || token.trim().length === 0) return null;
    return token;
  }

  async #statQrcode(dataDir: string): Promise<{ version: string; updatedAt: number } | null> {
    try {
      const info = await this.#fs.stat(qrcodePath(dataDir));
      return { version: versionFor(info), updatedAt: info.mtimeMs };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }
}

function qrcodePath(dataDir: string): string {
  return join(dataDir, "cache", "qrcode.png");
}

function versionFor(info: { mtimeMs: number; size: number }): string {
  return `${info.mtimeMs}:${info.size}`;
}

function buildWebuiUrl(base: string, token: string): string {
  const parsed = new URL(base);
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}/webui?token=${encodeURIComponent(token)}`;
}

function isNotFound(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}
