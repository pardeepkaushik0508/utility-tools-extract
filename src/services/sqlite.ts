import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Client, Database, Result } from './database.ts';

export const SQLITE_PREFIX = 'sqlite:';

/** The store is written for PostgreSQL; these are the few places where SQLite spells it differently. */
export function toSqlite(sql: string): string {
  return sql
    .replace(/^BEGIN$/, 'BEGIN IMMEDIATE')
    .replace(
      /BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY/g,
      'INTEGER PRIMARY KEY AUTOINCREMENT',
    )
    .replace(/DEFAULT now\(\)/g, 'DEFAULT CURRENT_TIMESTAMP')
    .replace(/::[a-z]+(?:\[\])?/g, '')
    .replace(/ COLLATE "C"/g, '')
    .replace(/= ANY\((\$\d+)\)/g, 'IN (SELECT value FROM json_each($1))')
    .replace(/unnest\(([^)]*)\)/g, (_, list: string) => {
      const args = list.split(',').map((a) => a.trim());
      const columns = args.map((a) => `json_extract(${a}, '$[' || key || ']')`);
      return `(SELECT ${columns.join(', ')} FROM json_each(${args[0]}))`;
    });
}

function toValue(v: unknown): SQLInputValue {
  if (typeof v === 'boolean') return v ? 1 : 0;
  return (Array.isArray(v) ? JSON.stringify(v) : v) as SQLInputValue;
}

function fromValue(value: unknown, type: string | null | undefined): unknown {
  if (value === null) return null;
  if (type === 'JSON') return JSON.parse(value as string);
  return type === 'BOOLEAN' ? value === 1 : value;
}

/** SQL mistakes and broken constraints; everything else (full disk, locked or damaged file) is an outage. */
const CODE_ERRORS = [1, 19, 20, 25];

function run(db: DatabaseSync, sql: string, args?: unknown[]): Result {
  // BEGIN IMMEDIATE already is the lock.
  if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
  try {
    if (!args && !sql.startsWith('SELECT')) {
      db.exec(toSqlite(sql));
      return { rows: [], rowCount: null };
    }
    const statement = db.prepare(toSqlite(sql));
    const named = Object.fromEntries((args ?? []).map((v, i) => [`$${i + 1}`, toValue(v)]));
    const columns = statement.columns();
    if (!columns.length) return { rows: [], rowCount: Number(statement.run(named).changes) };
    const rows = statement
      .all(named)
      .map((row) =>
        Object.fromEntries(columns.map((c) => [c.name, fromValue(row[c.name], c.type)])),
      );
    return { rows, rowCount: rows.length };
  } catch (err) {
    const { errcode } = err as { errcode?: number };
    if (errcode && CODE_ERRORS.includes(errcode & 255))
      Object.assign(err as Error, { code: '42000' });
    throw err;
  }
}

/**
 * One file on a persistent disk, for a single instance. Processes on the same machine may share it.
 * There is one connection, so calls outside a transaction wait until the current one has ended.
 * shortcut: a query blocks the event loop; use PostgreSQL when more than one instance is needed.
 */
export function openSqlite(url: string): Database {
  const file = url.slice(SQLITE_PREFIX.length);
  // A missing folder is an error, not created: on a missing mount the budget would be lost silently.
  const db = new DatabaseSync(file, { timeout: 10_000 });
  // FULL: a request that was counted stays counted, even after a power cut.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
  let last: Promise<void> = Promise.resolve();
  const connect = async (): Promise<Client> => {
    const previous = last;
    let done = () => {};
    last = new Promise((resolve) => (done = resolve));
    await previous;
    return {
      query: (sql, args) =>
        new Promise((resolve) => {
          resolve(run(db, sql, args));
        }),
      release: () => {
        if (db.isOpen && db.isTransaction) db.exec('ROLLBACK');
        done();
      },
    };
  };
  return {
    connect,
    query: async (sql, args) => {
      const client = await connect();
      try {
        return await client.query(sql, args);
      } finally {
        client.release();
      }
    },
    end: async () => {
      await last;
      if (db.isOpen) db.close();
    },
  };
}

/** On Render only a mounted disk survives a deploy, and a mount is a device of its own. */
export function assertPersistent(url: string, onRender = !!process.env.RENDER): void {
  if (!onRender || !url.startsWith(SQLITE_PREFIX)) return;
  const folder = dirname(url.slice(SQLITE_PREFIX.length));
  if (statSync(folder).dev === statSync('/').dev) {
    throw new Error(`${folder} is not on a persistent disk: the request budget would be reset.`);
  }
}
