import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createPool } from '../../src/services/database.ts';
import { assertPersistent } from '../../src/services/sqlite.ts';

const dir = mkdtempSync(join(tmpdir(), 'extract-sqlite-unit-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const open = (path: string) => createPool(`sqlite:${path}`, { error: () => {} });

describe('SQLite', () => {
  it('does not create a missing folder, where the budget would silently start again', () => {
    expect(() => open(join(dir, 'missing/extract.db'))).toThrow('unable to open');
  });

  it('refuses a file on Render that is not on a mounted disk', () => {
    const url = 'sqlite:/extract.db';
    expect(() => assertPersistent(url, true)).toThrow('persistent disk');
    expect(() => assertPersistent(url, false)).not.toThrow();
    expect(() => assertPersistent('postgresql://db.example/x', true)).not.toThrow();
  });

  it('keeps a call outside a transaction out of it, and undoes only the transaction', async () => {
    const db = open(join(dir, 'a.db'));
    await db.query('CREATE TABLE t (n INTEGER)', []);
    const client = await db.connect();
    await client.query('BEGIN');
    await client.query('INSERT INTO t VALUES ($1)', [1]);
    const outside = db.query('INSERT INTO t VALUES ($1)', [2]);
    client.release(true);
    await outside;
    expect((await db.query('SELECT n FROM t')).rows).toEqual([{ n: 2 }]);
    await db.end();
  });
});
