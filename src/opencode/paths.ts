import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Resolve the OpenCode config root without touching the user's default profile unless configured. */
export function resolveOpenCodeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  const configured = env.OPENCODE_CONFIG_DIR?.trim();
  if (configured && configured.length > 0) return resolve(configured);
  const configHome =
    env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0
      ? resolve(env.XDG_CONFIG_HOME)
      : join(home, ".config");
  return join(configHome, "opencode");
}
