import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "./helpers.js";

const INSTALL_META_FILE = ".opencode-qq-install.json";

export interface InstallMetadata {
  source: string;
  archiveName: string | null;
  archiveSha256: string | null;
  installedAt: number;
  installedBy: string;
}

export async function writeInstallMetadata(
  targetDir: string,
  metadata: InstallMetadata,
): Promise<void> {
  await writeFile(join(targetDir, INSTALL_META_FILE), JSON.stringify(metadata), {
    encoding: "utf8",
    mode: 0o600,
  });
}

export async function readInstallMetadata(targetDir: string): Promise<InstallMetadata | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(targetDir, INSTALL_META_FILE), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (
    typeof raw.source !== "string" ||
    typeof raw.installedAt !== "number" ||
    !Number.isFinite(raw.installedAt) ||
    typeof raw.installedBy !== "string" ||
    (raw.archiveName !== null && typeof raw.archiveName !== "string") ||
    (raw.archiveSha256 !== null && typeof raw.archiveSha256 !== "string")
  ) {
    return null;
  }
  return {
    source: raw.source,
    archiveName: typeof raw.archiveName === "string" ? raw.archiveName : null,
    archiveSha256: typeof raw.archiveSha256 === "string" ? raw.archiveSha256 : null,
    installedAt: raw.installedAt,
    installedBy: raw.installedBy,
  };
}
