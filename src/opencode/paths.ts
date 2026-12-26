import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ResolveOpenCodeConfigDirOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** `opencode.config_dir` from the bridge config; takes precedence when non-empty. */
  configDir?: string | null;
}

/**
 * Resolve the OpenCode profile root. An explicit bridge config dir wins, then
 * OPENCODE_CONFIG_DIR, then the standard XDG default.
 */
export function resolveOpenCodeConfigDir(options: ResolveOpenCodeConfigDirOptions = {}): string {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const configuredConfig = options.configDir?.trim();
  if (configuredConfig && configuredConfig.length > 0) return resolve(configuredConfig);
  const configuredEnv = env.OPENCODE_CONFIG_DIR?.trim();
  if (configuredEnv && configuredEnv.length > 0) return resolve(configuredEnv);
  const configHome =
    env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0
      ? resolve(env.XDG_CONFIG_HOME)
      : join(home, ".config");
  return join(configHome, "opencode");
}
