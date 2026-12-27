import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { AppError } from '../utils/errors.ts';
import type { Logger } from '../utils/logger.ts';
import { openSqlite, SQLITE_PREFIX } from './sqlite.ts';

export interface Result {
  rows: unknown[];
  rowCount: number | null;
}
interface Queryable {
  query(sql: string, args?: unknown[]): Promise<Result>;
}
export interface Client extends Queryable {
  /** `true` closes the connection, which rolls back an open transaction. */
  release(destroy?: boolean): void;
}
export interface Database extends Queryable {
  connect(): Promise<Client>;
  end(): Promise<void>;
}

const INT8 = 20;
const MIGRATIONS = new URL('../../migrations/', import.meta.url);

export function createPool(url: string, log: Pick<Logger, 'error'>): Database {
  if (url.startsWith(SQLITE_PREFIX)) return openSqlite(url);
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15_000,
    // Counts and millisecond times are far below 2^53.
    types: {
      getTypeParser: ((oid: number, format?: 'text') =>
        oid === INT8
          ? Number
          : (pg.types.getTypeParser(oid, format) as unknown)) as typeof pg.types.getTypeParser,
    },
  });
  // Without a listener, a dropped idle connection would end the process.
  pool.on('error', (err) => log.error({ err }, 'database connection lost'));
  return pool;
}

/** Outages become a 503 that callers can retry; mistakes in a query stay internal errors. */
export function storageError(err: unknown): unknown {
  const code = (err as { code?: string }).code;
  if (err instanceof AppError || (code && /^(?!08|28|3D|53|57)[0-9A-Z]{5}$/.test(code))) return err;
  return new AppError('STORAGE_UNAVAILABLE', 503, 'The database is unavailable.', 30);
}

/** Applies the missing files of migrations/ in order. Safe to run from several processes at once. */
export async function migrate(db: Database): Promise<string[]> {
  const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':migrate'))`);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
    );
    const done = await client.query('SELECT name FROM schema_migrations');
    const applied = new Set(done.rows.map((r) => (r as { name: string }).name));
    const missing = files.filter((f) => !applied.has(f));
    for (const file of missing) {
      await client.query(await readFile(new URL(file, MIGRATIONS), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }
    await client.query('COMMIT');
    client.release();
    return missing;
  } catch (err) {
    client.release(true); // Closing the connection rolls everything back.
    throw err;
  }
}
