import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PluginConfig } from "../config/schema.js";
import {
  assertManifestCompatible,
  type PackageJson,
  type PackageManifest,
  PluginLoadError,
  parsePackageManifest,
  readPackageJsonFile,
  resolveEntry,
} from "./manifest-contract.js";
import type { PluginCapability, PluginDefinition } from "./sdk.js";

export type { PackageJson, PackageManifest } from "./manifest-contract.js";
export { manifestSchema, normalizeUiRelativePath } from "./manifest-contract.js";
export {
  assertManifestCompatible,
  PluginLoadError,
  parsePackageManifest,
  readPackageJsonFile,
  resolveEntry,
};

export interface LoadedPluginModule {
  manifest: PackageManifest;
  definition: PluginDefinition<unknown>;
  entryPath: string;
  packageRoot: string | null;
}

export async function loadPluginModule(
  spec: PluginConfig,
  pluginId: string,
  coreVersion: string,
): Promise<LoadedPluginModule> {
  const target =
    spec.package !== undefined
      ? await resolvePackageTarget(spec.package)
      : await resolveLocalTarget(spec.path ?? "");

  // Validate the package descriptor before importing any plugin code. A bad
  // manifest must fail without executing user modules.
  if (target.packageManifest !== null) {
    assertPluginId(target.packageManifest, pluginId);
    assertManifestCompatible(target.packageManifest, coreVersion);
  }
  await assertEntryFile(target.entryPath);

  const imported = await importModule(target.entryPath);
  const exported = imported.default ?? imported.plugin ?? imported;
  if (!isDefinition(exported)) {
    throw new PluginLoadError(
      "module",
      "plugin entry must default-export an object with a setup(context) function",
    );
  }

  const moduleManifest =
    exported.manifest === undefined
      ? null
      : parsePackageManifest(exported.manifest, `${target.entryPath}#manifest`);
  const packageManifest = target.packageManifest;

  if (moduleManifest !== null && packageManifest !== null) {
    if (moduleManifest.id !== packageManifest.id) {
      throw new PluginLoadError(
        "id_mismatch",
        `manifest id '${moduleManifest.id}' does not match package.json opencodeQq.id '${packageManifest.id}'`,
      );
    }
    if (moduleManifest.version !== packageManifest.version) {
      throw new PluginLoadError(
        "id_mismatch",
        `manifest version '${moduleManifest.version}' does not match package.json opencodeQq.version '${packageManifest.version}'`,
      );
    }
  }

  const manifest = moduleManifest ?? packageManifest;
  if (manifest === null || manifest === undefined) {
    throw new PluginLoadError(
      "manifest",
      "missing plugin manifest: export `manifest` or add `opencodeQq` to package.json",
    );
  }
  // A module-only manifest has not been validated yet (there was no package
  // descriptor to check before import).
  if (packageManifest === null) {
    assertPluginId(manifest, pluginId);
    assertManifestCompatible(manifest, coreVersion);
  }

  const capabilities = new Set<PluginCapability>(manifest.capabilities ?? []);
  return {
    manifest: { ...manifest, capabilities: [...capabilities] },
    definition: exported as PluginDefinition<unknown>,
    entryPath: target.entryPath,
    packageRoot: target.packageRoot,
  };
}

function assertPluginId(manifest: PackageManifest, pluginId: string): void {
  if (manifest.id !== pluginId) {
    throw new PluginLoadError(
      "id_mismatch",
      `config key '${pluginId}' does not match plugin id '${manifest.id}'`,
    );
  }
}

async function assertEntryFile(entryPath: string): Promise<void> {
  const info = await stat(entryPath).catch(() => null);
  if (info === null || !info.isFile()) {
    throw new PluginLoadError("module", `plugin entry does not exist: ${entryPath}`);
  }
}

interface ResolvedTarget {
  entryPath: string;
  packageRoot: string | null;
  packageJson: PackageJson | null;
  packageJsonPath: string | null;
  packageManifest: PackageManifest | null;
}

async function resolveLocalTarget(path: string): Promise<ResolvedTarget> {
  if (path.trim().length === 0) {
    throw new PluginLoadError("not_found", "plugin path is empty");
  }
  const absolute = isAbsolute(path) ? path : resolve(path);
  const info = await stat(absolute).catch(() => null);
  if (info === null) {
    throw new PluginLoadError("not_found", `plugin path does not exist: ${absolute}`);
  }

  if (info.isFile()) {
    const packageRoot = await findPackageRoot(dirname(absolute));
    const packageJsonPath = packageRoot === null ? null : join(packageRoot, "package.json");
    const packageJson =
      packageJsonPath === null ? null : await readPackageJsonFile(packageJsonPath);
    return {
      entryPath: absolute,
      packageRoot,
      packageJson,
      packageJsonPath,
      packageManifest:
        packageJson?.opencodeQq === undefined
          ? null
          : parsePackageManifest(packageJson.opencodeQq, packageJsonPath ?? "package.json"),
    };
  }
  if (!info.isDirectory()) {
    throw new PluginLoadError("not_found", `plugin path is not a file or directory: ${absolute}`);
  }

  const packageJsonPath = join(absolute, "package.json");
  const packageJson = await readPackageJsonFile(packageJsonPath);
  const manifest =
    packageJson?.opencodeQq === undefined
      ? null
      : parsePackageManifest(packageJson.opencodeQq, packageJsonPath);
  const entry = await resolveEntry(absolute, packageJson, manifest?.entry);
  return {
    entryPath: entry,
    packageRoot: absolute,
    packageJson,
    packageJsonPath: packageJson === null ? null : packageJsonPath,
    packageManifest: manifest,
  };
}

async function resolvePackageTarget(specifier: string): Promise<ResolvedTarget> {
  let resolved: string;
  try {
    resolved = import.meta.resolve(specifier);
  } catch (error) {
    throw new PluginLoadError(
      "not_found",
      `cannot resolve package '${specifier}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!resolved.startsWith("file:")) {
    throw new PluginLoadError("module", `package '${specifier}' did not resolve to a file URL`);
  }
  const entryPath = fileURLToPath(resolved);
  const packageRoot = await findPackageRoot(dirname(entryPath));
  if (packageRoot === null) {
    throw new PluginLoadError(
      "package_json",
      `cannot find package.json for '${specifier}' above ${entryPath}`,
    );
  }
  const packageJsonPath = join(packageRoot, "package.json");
  const packageJson = await readPackageJsonFile(packageJsonPath);
  if (packageJson === null) {
    throw new PluginLoadError("package_json", `cannot read ${packageJsonPath}`);
  }
  const manifest =
    packageJson.opencodeQq === undefined
      ? null
      : parsePackageManifest(packageJson.opencodeQq, packageJsonPath);
  const entry =
    manifest?.entry !== undefined
      ? resolve(packageRoot, manifest.entry)
      : await resolveEntry(packageRoot, packageJson, undefined);
  return {
    entryPath: entry,
    packageRoot,
    packageJson,
    packageJsonPath,
    packageManifest: manifest,
  };
}

async function importModule(entryPath: string): Promise<Record<string, unknown>> {
  const url = pathToFileURL(entryPath);
  url.searchParams.set("v", String(Date.now()));
  try {
    return (await import(url.href)) as Record<string, unknown>;
  } catch (error) {
    throw new PluginLoadError(
      "module",
      `failed to import ${entryPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function findPackageRoot(start: string): Promise<string | null> {
  let current = resolve(start);
  for (;;) {
    const info = await stat(join(current, "package.json")).catch(() => null);
    if (info?.isFile()) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isDefinition(value: unknown): value is PluginDefinition<unknown> {
  return isRecord(value) && typeof value.setup === "function";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
