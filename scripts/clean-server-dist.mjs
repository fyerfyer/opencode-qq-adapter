import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = join(rootDir, "dist");

if (!existsSync(distDir)) process.exit(0);

// Remove stale compiled server files while preserving the WebUI build output.
for (const entry of readdirSync(distDir)) {
  if (entry === "webui") continue;
  rmSync(join(distDir, entry), { recursive: true, force: true });
}
