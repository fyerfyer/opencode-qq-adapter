import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  readWebuiIndex,
  webuiDistRoot,
  webuiIndexPath,
} from "../../src/internal-http/webui-static.js";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));

describe("WebUI static paths", () => {
  it("defaults to dist/webui inside the package", () => {
    expect(webuiDistRoot({})).toBe(join(packageRoot, "dist", "webui"));
    expect(webuiIndexPath({})).toBe(join(packageRoot, "dist", "webui", "index.html"));
  });

  it("treats a non-empty OPENCODE_QQ_WEBUI_DIST as the WebUI root directory", () => {
    const webuiRoot = join(tmpdir(), "custom-webui-root");
    expect(webuiDistRoot({ OPENCODE_QQ_WEBUI_DIST: webuiRoot })).toBe(resolve(webuiRoot));
    expect(webuiIndexPath({ OPENCODE_QQ_WEBUI_DIST: webuiRoot })).toBe(
      join(resolve(webuiRoot), "index.html"),
    );
    expect(webuiDistRoot({ OPENCODE_QQ_WEBUI_DIST: "relative-webui" })).toBe(
      resolve("relative-webui"),
    );
    expect(webuiDistRoot({ OPENCODE_QQ_WEBUI_DIST: "" })).toBe(join(packageRoot, "dist", "webui"));
  });

  it("reads index.html from the configured WebUI root and returns null when missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-webui-static-"));
    try {
      const env = { OPENCODE_QQ_WEBUI_DIST: root };
      expect(await readWebuiIndex(env)).toBeNull();

      await writeFile(join(root, "index.html"), "<!doctype html><title>fixture</title>", "utf8");
      expect(await readWebuiIndex(env)).toBe("<!doctype html><title>fixture</title>");

      await rm(join(root, "index.html"));
      expect(await readWebuiIndex(env)).toBeNull();
      expect(await readWebuiIndex({ OPENCODE_QQ_WEBUI_DIST: join(root, "missing") })).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
