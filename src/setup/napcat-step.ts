import { dirname } from "node:path";
import { randomToken } from "../util/token.js";
import {
  type CommandRunner,
  defaultRunner,
  detectComposeCommand,
  isPortAvailable,
  type NapCatDockerResult,
  setupNapCatDocker,
} from "./napcat-docker.js";
import { type NapcatProbeResult, probeNapcatWebSocket } from "./napcat-probe.js";
import type { Prompt } from "./prompt.js";

export type NapCatMode = "docker" | "existing" | "skip";

export interface NapcatStepOptions {
  napcat?: NapCatMode;
  napcatUrl?: string;
  napcatToken?: string;
  wsPort?: number;
  webuiPort?: number;
  runner?: CommandRunner;
  sleep?: (ms: number) => Promise<void>;
  portAvailable?: (port: number) => Promise<boolean>;
  probeNapcat?: (url: string, token: string) => Promise<NapcatProbeResult>;
}

export interface ResolvedNapcat {
  mode: NapCatMode;
  accessToken: string;
  wsUrl: string;
  started: boolean;
  webuiUrl: string | null;
  webuiToken: string | null;
  warnings: string[];
}

export async function resolveNapcatMode(
  prompt: Prompt | null,
  options: NapcatStepOptions,
  dataDir: string,
  configPath: string,
  output: (line: string) => void,
  force: boolean,
  existingAccessToken: string,
  existingWsUrl: string,
): Promise<ResolvedNapcat> {
  const warnings: string[] = [];
  const wsPort = options.wsPort ?? 3001;
  const webuiPort = options.webuiPort ?? 6099;
  let mode = options.napcat;
  let dockerAvailable = false;
  if (mode === undefined) {
    try {
      await detectComposeCommand(options.runner ?? defaultRunner);
      dockerAvailable = true;
    } catch {
      dockerAvailable = false;
    }
    if (prompt !== null) {
      const existingDetected = existingWsUrl.length > 0 || existingAccessToken.length > 0;
      const choices: Array<{ value: NapCatMode; label: string }> = [];
      if (existingDetected) {
        choices.push({
          value: "existing",
          label: "Use the existing NapCat (detected from .env)",
        });
        if (dockerAvailable) {
          choices.push({
            value: "docker",
            label: "Start a new NapCat Docker container (may replace the current one)",
          });
        } else {
          output("      Docker Compose is not available; skipping the Docker option.");
        }
      } else {
        if (dockerAvailable) {
          choices.push({
            value: "docker",
            label: "Start a new NapCat Docker container (recommended)",
          });
        } else {
          output("      Docker Compose is not available; skipping the Docker option.");
        }
        choices.push({ value: "existing", label: "Use an existing NapCat" });
      }
      choices.push({ value: "skip", label: "Skip for now and configure manually" });
      mode = await prompt.select("NapCat setup:", choices, 0);
    } else {
      mode = "skip";
    }
  }

  if (mode === "docker") {
    const accessToken = options.napcatToken ?? randomToken(24);
    try {
      const result: NapCatDockerResult = await setupNapCatDocker({
        configDir: dirname(configPath),
        dataDir,
        accessToken,
        wsPort,
        webuiPort,
        force,
        runner: options.runner,
        sleep: options.sleep,
        portAvailable: options.portAvailable ?? isPortAvailable,
        onProgress: (line) => output(`      ${line}`),
      });
      return {
        mode,
        accessToken,
        wsUrl: result.wsUrl,
        started: result.started,
        webuiUrl: result.webuiUrl,
        webuiToken: result.webuiToken,
        warnings: [...warnings, ...result.warnings],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`NapCat Docker setup failed: ${message}`);
      warnings.push(
        "The bridge config will still be written. Fix Docker/ports and rerun setup, or use the existing NapCat mode.",
      );
      return {
        mode,
        accessToken,
        wsUrl: `ws://127.0.0.1:${wsPort}`,
        started: false,
        webuiUrl: null,
        webuiToken: null,
        warnings,
      };
    }
  }

  if (mode === "existing") {
    let wsUrl =
      options.napcatUrl ?? (existingWsUrl.length > 0 ? existingWsUrl : `ws://127.0.0.1:${wsPort}`);
    let accessToken = options.napcatToken ?? existingAccessToken;
    if (prompt !== null) {
      for (;;) {
        wsUrl = await prompt.ask("NapCat WebSocket URL", wsUrl);
        const hint =
          accessToken.length > 0
            ? "leave empty to keep the current token"
            : "leave empty if not set";
        const entered = (await prompt.password(`NapCat access token (${hint})`)).trim();
        if (entered.length > 0) accessToken = entered;
        if (accessToken.length === 0) {
          warnings.push("NapCat access token is empty; only use this for loopback testing.");
          break;
        }
        const check = await (options.probeNapcat ?? probeNapcatWebSocket)(wsUrl, accessToken);
        if (check.ok) {
          output("      Connection and access token verified.");
          break;
        }
        const message = check.error ?? "unknown error";
        warnings.push(`NapCat WebSocket check failed: ${message}`);
        output(`      Warning: ${message}`);
        const retryable = check.code === "token_rejected" || check.code === "invalid_url";
        if (!retryable) {
          output(
            "      Setup will continue; verify the connection after NapCat is running and logged in.",
          );
          break;
        }
        const retry = await prompt.confirm("Retry NapCat URL and access token?", true);
        if (!retry) break;
      }
    } else if (accessToken.length === 0) {
      warnings.push("NapCat access token is empty; only use this for loopback testing.");
    } else if (options.probeNapcat !== undefined) {
      const check = await options.probeNapcat(wsUrl, accessToken);
      if (!check.ok) {
        warnings.push(`NapCat WebSocket check failed: ${check.error ?? "unknown error"}`);
      }
    }
    return {
      mode,
      accessToken,
      wsUrl,
      started: false,
      webuiUrl: null,
      webuiToken: null,
      warnings,
    };
  }

  const accessToken = options.napcatToken ?? randomToken(24);
  warnings.push(
    "NapCat was not started. Configure its WebSocket server with the token shown below.",
  );
  return {
    mode: "skip",
    accessToken,
    wsUrl: options.napcatUrl ?? `ws://127.0.0.1:${wsPort}`,
    started: false,
    webuiUrl: null,
    webuiToken: null,
    warnings,
  };
}
