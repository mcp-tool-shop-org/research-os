import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

import { ResearchOSError } from '../errors.js';
import {
  applySchema,
  DEFAULT_BUSY_TIMEOUT_MS,
  MANAGED_TABLES,
  SCHEMA_VERSION,
} from './schema.js';

export class IndexSchemaMismatchError extends ResearchOSError {
  constructor(
    public readonly dbPath: string,
    public readonly foundVersion: number | null,
    public readonly expectedVersion: number,
  ) {
    const foundDesc = foundVersion === null ? 'missing/invalid' : `v${foundVersion}`;
    const relation =
      foundVersion !== null && foundVersion > expectedVersion
        ? 'newer than this version of research-os supports'
        : 'incompatible with this version of research-os';
    super(
      `Index schema version at ${dbPath} is ${foundDesc} (expected v${expectedVersion}); index is ${relation}.`,
      'INDEX_SCHEMA_MISMATCH',
      `Run \`research-os index build --all\` to rebuild the index at schema v${expectedVersion}. See handbook/recovery.md.`,
    );
    this.name = 'IndexSchemaMismatchError';
  }
}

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

function readStoredSchemaVersion(db: Database.Database): number | null {
  try {
    const row = db
      .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
      .get() as { value?: unknown } | undefined;
    if (row && typeof row.value === 'string') {
      const trimmed = row.value.trim();
      if (/^-?\d+$/.test(trimmed)) {
        const n = Number.parseInt(trimmed, 10);
        if (Number.isSafeInteger(n)) return n;
      }
    }
  } catch {
    // Fresh/empty DB without a meta table yet, or unreadable meta table.
    return null;
  }
  return null;
}

/**
 * B-IDX-002 / 8f995b47 — schema-version enforcement using an exclusive
 * in-place transactional rebuild on writable opens (no uncoordinated rmSync
 * of live DB/WAL/SHM files while concurrent readers may be attached).
 */
function reconcileSchemaInPlace(db: Database.Database): void {
  const stored = readStoredSchemaVersion(db);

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
      if (opts.readonly) {
        const stored = readStoredSchemaVersion(db);
        if (stored !== SCHEMA_VERSION) {
          throw new IndexSchemaMismatchError(dbPath, stored, SCHEMA_VERSION);
        }
      } else {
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
