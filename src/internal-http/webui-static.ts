import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The Vite build writes into `<package>/dist/webui`. Keeping the SPA inside the
 * npm package means `opencode-qq` can serve it without a second process.
 */
export function webuiDistRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENCODE_QQ_WEBUI_DIST;
  if (override !== undefined && override.length > 0) return resolve(override);
  const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
  return join(packageRoot, "dist", "webui");
}

export function webuiIndexPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(webuiDistRoot(env), "index.html");
}

export async function readWebuiIndex(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  try {
    return await readFile(webuiIndexPath(env), "utf8");
  } catch {
    return null;
  }
}
