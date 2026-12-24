import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";

export interface Migration {
  version: number;
  sql: string;
}

const MIGRATION_FILE_PATTERN = /^(\d{4})_([a-z0-9]+(?:[_-][a-z0-9]+)*)\.sql$/;
const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

/**
 * Load and validate SQL migrations from a directory.
 *
 * Files must be named `NNNN_slug.sql` with unique, continuous versions
 * starting at 1. Any invalid layout fails fast instead of silently skipping
 * migrations.
 */
export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`迁移目录不存在：${dir}。若正在运行构建产物（dist），请先执行 pnpm build。`);
  }
  const entries = readdirSync(dir, { withFileTypes: true });
  if (entries.length === 0) {
    throw new Error(`迁移目录为空：${dir}`);
  }

  const files = entries.map((entry) => {
    const match = entry.isFile() ? MIGRATION_FILE_PATTERN.exec(entry.name) : null;
    if (!match) {
      throw new Error(`非法迁移文件名：${entry.name}（位于 ${dir}，文件名必须为 NNNN_slug.sql）`);
    }
    const version = Number(match[1]);
    if (version < 1) {
      throw new Error(`非法迁移版本 ${match[1]}：${entry.name}`);
    }
    return { version, name: entry.name };
  });

  const byVersion = new Map<number, string>();
  for (const file of files) {
    const existing = byVersion.get(file.version);
    if (existing !== undefined) {
      throw new Error(`重复的迁移版本 ${file.version}：${existing} 与 ${file.name}`);
    }
    byVersion.set(file.version, file.name);
  }

  const sorted = [...files].sort((a, b) => a.version - b.version);
  for (const [index, file] of sorted.entries()) {
    const expected = index + 1;
    if (file.version !== expected) {
      throw new Error(
        `迁移版本必须从 1 开始连续递增：期望 ${expected}，实际 ${file.version}（${file.name}）`,
      );
    }
  }

  return sorted.map((file) => ({
    version: file.version,
    sql: readFileSync(join(dir, file.name), "utf8"),
  }));
}

/** Migrations shipped with this build, loaded synchronously from `./migrations/`. */
export const MIGRATIONS: readonly Migration[] = loadMigrations();

/** Apply pending migrations in a single transaction per version. */
export function applyMigrations(
  db: Database.Database,
  migrations: readonly Migration[] = MIGRATIONS,
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);
  const applied = new Set(
    db
      .prepare("SELECT version FROM schema_migrations")
      .all()
      .map((row) => (row as { version: number }).version),
  );

  const knownVersions = new Set(migrations.map((migration) => migration.version));
  const maxVersion = migrations.reduce((max, migration) => Math.max(max, migration.version), 0);
  const newer = [...applied].filter((version) => version > maxVersion).sort((a, b) => a - b);
  if (newer.length > 0) {
    throw new Error(
      `数据库已应用迁移版本 ${newer.join(", ")}，高于当前程序支持的最大版本 ${maxVersion}；请升级程序后再启动。`,
    );
  }
  const unknown = [...applied]
    .filter((version) => !knownVersions.has(version))
    .sort((a, b) => a - b);
  if (unknown.length > 0) {
    throw new Error(
      `数据库包含未知迁移版本 ${unknown.join(", ")}（当前程序支持：${[...knownVersions].sort((a, b) => a - b).join(", ")}）。`,
    );
  }

  const apply = db.transaction((version: number, sql: string) => {
    db.exec(sql);
    db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
      version,
      Date.now(),
    );
  });
  for (const migration of migrations) {
    if (!applied.has(migration.version)) {
      apply(migration.version, migration.sql);
    }
  }
}
