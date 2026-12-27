import { readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createPool, migrate } from '../../src/services/database.ts';
import { DAY_MS, Store } from '../../src/services/store.service.ts';
import type { Notification } from '../../src/validators/notification.schema.ts';
import { body, emptyDatabase, fixture, newDatabase, setup } from '../helpers.ts';

const RESULTS = '/recruitment-tests/results/';
async function withRecord() {
  const t = setup();
  t.mock(RESULTS, 200, fixture('upsc-results.html'));
  const res = await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'results' });
  const record = body(res).data[0] as Notification;
  return { ...t, record };
}
const changed = (r: Notification, digit: string) => ({ ...r, fingerprint: digit.repeat(64) });

describe('migrations', () => {
  it('run once, also when two servers start together', async () => {
    const db = await emptyDatabase(newDatabase());
    const runs = await Promise.all([migrate(db), migrate(db)]);
    const files = await readdir(new URL('../../migrations/', import.meta.url));
    expect(runs.map((r) => r.length).sort()).toEqual([0, files.length]);
    expect(await migrate(db)).toEqual([]);
    await db.end();
  });
});

describe('when the database is away', () => {
  it('answers 503 and sends nothing to any source', async () => {
    const t = setup();
    await t.store.ping();
    await t.store.close();
    t.mock(RESULTS, 200, fixture('upsc-results.html'));
    const res = await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'results' });
    expect(res.status).toBe(503);
    expect(body(res).error.code).toBe('STORAGE_UNAVAILABLE');
    expect(t.agent.pendingInterceptors()).toHaveLength(1);
    expect((await t.get('/ready')).status).toBe(503);
    expect((await t.get('/health')).status).toBe(200);
  });

  it('reports a refused connection the same way, without the address', async () => {
    const url = 'postgresql://user:secret-pw@127.0.0.1:1/x';
    const store = new Store(setup().env, { error: () => {} }, createPool(url, { error: () => {} }));
    const error: Error = await store.budgets([]).then(
      () => new Error('no error'),
      (e: Error) => e,
    );
    expect(error).toMatchObject({ code: 'STORAGE_UNAVAILABLE', status: 503 });
    expect(error.message).not.toContain('secret-pw');
  });
});

describe('records and their deliveries', () => {
  it('queues each version once and replaces a version that was never sent', async () => {
    const { store, record } = await withRecord();
    const start = await store.deliveryReport();
    await store.saveRecord(record, 1);
    expect(await store.deliveryReport()).toEqual(start);
    await store.saveRecord(changed(record, 'a'), 2);
    expect(await store.deliveryReport()).toMatchObject({ pending: start.pending, superseded: 1 });
  });

  it('writes a record and its delivery together or not at all', async () => {
    const { store, record } = await withRecord();
    const before = await store.deliveryReport();
    const failing = store.batch(async () => {
      await store.saveRecord(changed(record, 'b'), 2);
      throw new Error('crash');
    });
    await expect(failing).rejects.toThrow('crash');
    expect((await store.record(record.id))!.record.fingerprint).toBe(record.fingerprint);
    expect(await store.deliveryReport()).toEqual(before);
  });

  it('does not queue a duplicate when two processes save the same version', async () => {
    const { store, record } = await withRecord();
    const { pending } = await store.deliveryReport();
    const next = changed(record, 'c');
    await Promise.all([store.saveRecord(next, 2), store.saveRecord(next, 2)]);
    expect(await store.deliveryReport()).toMatchObject({ pending, superseded: 1 });
  });

  it('prunes old history but never the current window or waiting deliveries', async () => {
    const t = await withRecord();
    const db = createPool(t.env.DATABASE_URL, { error: () => {} });
    const { pending } = await t.store.deliveryReport();
    await db.query(
      `INSERT INTO requests (at, source_id, path, kind, reason) VALUES ($1, 'x', '/', 'INITIAL', 'ADMIN_TEST')`,
      [Date.now() - 31 * DAY_MS],
    );
    await db.query('UPDATE deliveries SET created_at = 0');
    await t.store.prune();
    const { rows } = await db.query('SELECT count(*) AS n FROM requests');
    expect(rows).toEqual([{ n: 1 }]);
    expect(await t.store.deliveryReport()).toMatchObject({ pending });
    await db.end();
  });
});
