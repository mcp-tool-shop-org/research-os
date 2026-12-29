import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

import {
  applySchema,
  DEFAULT_BUSY_TIMEOUT_MS,
  MANAGED_TABLES,
  SCHEMA_VERSION,
} from './schema.js';

export interface OpenDbOptions {
  packPath: string;
  readonly?: boolean;
}

export function indexDbPath(packPath: string): string {
  return join(packPath, '.research-os', 'index.sqlite');
}

function ensureGitIgnore(packPath: string): void {
  const dir = join(packPath, '.research-os');
  const gi = join(dir, '.gitignore');
  if (!existsSync(gi)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(gi, '*\n', 'utf8');
  }
}

/**
 * B-IDX-002 / 8f995b47 — read-side schema-version enforcement using an
 * exclusive in-place transactional rebuild (no uncoordinated rmSync of live
 * DB/WAL/SHM files while concurrent readers may be attached).
 */
function reconcileSchemaInPlace(db: Database.Database): void {
  let stored: number | null = null;
  try {
    const row = db
      .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
      .get() as { value?: string } | undefined;
    if (row && typeof row.value === 'string') {
      const n = Number.parseInt(row.value, 10);
      if (Number.isFinite(n)) stored = n;
    }
  } catch {
    // Fresh/empty DB without a meta table yet.
    stored = null;
  }

  if (stored !== null && stored !== SCHEMA_VERSION) {
    db.exec('BEGIN EXCLUSIVE');
    try {
      for (const table of MANAGED_TABLES) {
        db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      db.exec('COMMIT');
    } catch (err) {
      if (db.inTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }
}

function isCorruptSqliteError(err: unknown): boolean {
  const code = (err as { code?: string })?.code ?? '';
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'SQLITE_NOTADB' ||
    code === 'SQLITE_CORRUPT' ||
    /not a database|database disk image is malformed/i.test(msg)
  );
}

function removeCorruptDbFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      /* best-effort cleanup before retry */
    }
  }
}

export function openIndexDb(opts: OpenDbOptions): Database.Database {
  const dbPath = indexDbPath(opts.packPath);
  if (!opts.readonly) {
    mkdirSync(dirname(dbPath), { recursive: true });
    ensureGitIgnore(opts.packPath);
  }

  const openAndInit = (): Database.Database => {
    const db = new Database(dbPath, {
      readonly: opts.readonly ?? false,
      fileMustExist: opts.readonly ?? false,
    });
    try {
      db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
      if (!opts.readonly) {
        reconcileSchemaInPlace(db);
        applySchema(db);
      }
      return db;
    } catch (err) {
      try {
        db.close();
      } catch {
        /* best-effort handle cleanup */
      }
      throw err;
    }
  };

  try {
    return openAndInit();
  } catch (err) {
    // Fall back to removing an unreadable/corrupt file only on writable open.
    if (!opts.readonly && existsSync(dbPath) && isCorruptSqliteError(err)) {
      removeCorruptDbFiles(dbPath);
      return openAndInit();
    }
    throw err;
  }
}
