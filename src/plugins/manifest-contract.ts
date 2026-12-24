import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import semver from "semver";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  PLUGIN_CAPABILITIES,
  type PluginCapability,
  type PluginManifest,
} from "./sdk.js";

export interface PackageManifest extends PluginManifest {
  entry?: string;
}

export interface PackageJson {
  name?: string;
  version?: string;
  type?: string;
  main?: string;
  module?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
  opencodeQq?: unknown;
}

export class PluginLoadError extends Error {
  readonly code:
    | "not_found"
    | "package_json"
    | "manifest"
    | "module"
    | "id_mismatch"
    | "incompatible";

  constructor(code: PluginLoadError["code"], message: string) {
    super(message);
    this.name = "PluginLoadError";
    this.code = code;
  }
}

const capabilitySchema = z.enum(PLUGIN_CAPABILITIES);

const uiManifestSchema = z
  .object({
    root: z.string().min(1).max(200).optional(),
    entry: z.string().min(1).max(300).optional(),
  })
  .strict();

export const manifestSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,63}$/, "plugin id must be lowercase letters, digits or dashes"),
    name: z.string().min(1).max(120),
    version: z
      .string()
      .min(1)
      .refine((value) => semver.valid(value) !== null, "plugin version must be valid semver"),
    apiVersion: z.literal(PLUGIN_API_VERSION),
    description: z.string().max(500).optional(),
    capabilities: z.array(capabilitySchema).default([]),
    engines: z
      .object({
        opencodeQq: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    /** Package-relative ESM entry; ignored by the public runtime manifest. */
    entry: z.string().min(1).optional(),
    ui: uiManifestSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.ui?.root !== undefined) {
      try {
        normalizeUiRelativePath(value.ui.root, "ui.root");
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          path: ["ui", "root"],
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (value.ui?.entry !== undefined) {
      try {
        normalizeUiRelativePath(value.ui.entry, "ui.entry");
        if (!value.ui.entry.toLowerCase().endsWith(".html")) {
          throw new Error("ui.entry must point to an HTML file");
        }
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          path: ["ui", "entry"],
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });

/** Normalize a package-relative UI path and reject traversal or absolute paths. */
export function normalizeUiRelativePath(value: string, label = "UI path"): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  const normalized = value.replaceAll("\\", "/").trim();
  if (normalized.startsWith("/") || isAbsolute(normalized)) {
    throw new Error(`${label} must be relative`);
  }
  if (normalized.includes("\0")) throw new Error(`${label} contains a null byte`);
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`${label} must not contain empty, '.' or '..' segments`);
  }
  return segments.join("/");
}

export function parsePackageManifest(value: unknown, source: string): PackageManifest {
  const declaredApiVersion = isRecord(value) ? value.apiVersion : undefined;
  if (declaredApiVersion !== undefined && declaredApiVersion !== PLUGIN_API_VERSION) {
    throw new PluginLoadError(
      "incompatible",
      `plugin API version ${String(declaredApiVersion)} is not supported in ${source}; upgrade the plugin manifest to apiVersion ${PLUGIN_API_VERSION}`,
    );
  }

  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new PluginLoadError("manifest", `invalid plugin manifest in ${source}: ${details}`);
  }
  const entry = isRecord(value) && typeof value.entry === "string" ? value.entry : undefined;
  return { ...parsed.data, ...(entry !== undefined ? { entry } : {}) };
}

export function assertManifestCompatible(manifest: PackageManifest, coreVersion: string): void {
  const range = manifest.engines?.opencodeQq;
  if (range === undefined) return;
  if (semver.validRange(range) === null) {
    throw new PluginLoadError(
      "incompatible",
      `plugin ${manifest.id} declares an invalid engines.opencodeQq range: ${range}`,
    );
  }
  if (!semver.satisfies(coreVersion, range, { includePrerelease: true })) {
    throw new PluginLoadError(
      "incompatible",
      `plugin ${manifest.id} requires opencode-qq ${range}, running ${coreVersion}`,
    );
  }
}

export async function readPackageJsonFile(path: string): Promise<PackageJson | null> {
  try {
    const source = await readFile(path, "utf8");
    const parsed = JSON.parse(source) as unknown;
    if (!isRecord(parsed)) return null;
    return parsed as PackageJson;
  } catch {
    return null;
  }
}

export async function resolveEntry(
  root: string,
  packageJson: PackageJson | null,
  manifestEntry: string | undefined,
): Promise<string> {
  const candidates: string[] = [];
  if (manifestEntry !== undefined) candidates.push(manifestEntry);
  const exported = entryFromExports(packageJson?.exports);
  if (exported !== undefined) candidates.push(exported);
  if (typeof packageJson?.module === "string") candidates.push(packageJson.module);
  if (typeof packageJson?.main === "string") candidates.push(packageJson.main);
  candidates.push("src/index.ts", "src/index.js", "index.ts", "index.js", "dist/index.js");

  for (const candidate of candidates) {
    const absolute = resolve(root, candidate);
    const info = await stat(absolute).catch(() => null);
    if (info?.isFile()) return absolute;
  }
  throw new PluginLoadError(
    "module",
    `cannot determine plugin entry under ${root}; add opencodeQq.entry, exports["."] or src/index.ts`,
  );
}

function entryFromExports(exportsField: unknown): string | undefined {
  if (typeof exportsField === "string") return exportsField;
  if (!isRecord(exportsField)) return undefined;
  const dot = exportsField["."];
  if (typeof dot === "string") return dot;
  if (!isRecord(dot)) return undefined;
  for (const key of ["import", "default", "node", "types"]) {
    const value = dot[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type { PluginCapability };
