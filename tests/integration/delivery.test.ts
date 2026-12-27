import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Agent } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeliveryService } from '../../src/services/delivery.service.ts';
import type { Notification } from '../../src/validators/notification.schema.ts';
import { body, fixture, newKey, setup } from '../helpers.ts';

type Message = { deliveryId: string; revision: number; record: Notification };
const { createIngest } = createRequire(import.meta.url)(
  '../../integrations/utilitytools/extractIngest.cjs',
) as { createIngest: (options: object) => RequestListener };

const PATH = '/api/integrations/data-extract';
const RESULTS = '/recruitment-tests/results/';
const MINUTE = 60_000;
const servers: Server[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const s of servers.splice(0)) s.close();
});
async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** What the UtilityTools side keeps, in memory. */
function memoryStore() {
  const answers = new Map<string, { version: string; result?: string }>();
  const applied: Message[] = [];
  return {
    applied,
    begin(id: string, version: string) {
      const seen = answers.get(id);
      if (!seen) answers.set(id, { version });
      if (!seen) return { state: 'new' };
      if (seen.version !== version) return { state: 'conflict' };
      return seen.result ? { state: 'done', result: seen.result } : { state: 'busy' };
    },
    apply: (message: Message) => {
      const known = applied.some((m) => m.record.id === message.record.id);
      applied.push(message);
      return known ? 'UPDATED' : 'CREATED';
    },
    finish: (id: string, result: string) => void (answers.get(id)!.result = result),
    abort: (id: string) => void answers.delete(id),
    held: (pages: { id: string; url: string }[]) =>
      pages.filter((p) => p.url.includes('held')).map((p) => p.id),
  };
}
const quiet = { error: () => {} };

/** The service with stored records, delivering over real HTTP to `handler`. */
async function delivering(handler: (keys: Record<string, string>) => RequestListener, env = {}) {
  const keys = { DELIVERY_API_KEY: newKey(), DELIVERY_SIGNING_SECRET: newKey() };
  const t = setup({ DELIVERY_URL: `https://utilitytools.example${PATH}`, ...keys, ...env });
  const origin = await listen(handler(keys));
  const agent = new Agent().compose(
    (dispatch) => (options, h) => dispatch({ ...options, origin }, h),
  );
  const start = () =>
    new DeliveryService(t.env, t.store, t.log, new AbortController().signal, agent);
  const delivery = start();
  t.mock(RESULTS, 200, fixture('upsc-results.html'));
  const res = await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'results' });
  const records = body(res).data as Notification[];
  const deliverAll = async () => {
    while (await delivery.runNextJob());
  };
  return {
    ...t,
    keys,
    delivery,
    start,
    records,
    deliverAll,
    report: () => t.store.deliveryReport(),
  };
}
/** The real receiver with an in-memory store. */
function receiver(store = memoryStore()) {
  const handler = (keys: Record<string, string>) =>
    express().use(
      PATH,
      createIngest({
        apiKeys: [keys.DELIVERY_API_KEY],
        signingSecrets: [keys.DELIVERY_SIGNING_SECRET],
        store,
        log: quiet,
      }),
    ) as RequestListener;
  return { store, handler };
}

describe('from source to UtilityTools', () => {
  it('delivers every record once, signed, and leaves no secret in the log', async () => {
    const { store, handler } = receiver();
    const t = await delivering(handler);
    await t.deliverAll();
    expect(store.applied.map((m) => m.record.id).sort()).toEqual(t.records.map((r) => r.id).sort());
    expect(store.applied[0]!.record).toEqual(
      (await t.store.record(store.applied[0]!.record.id))!.record,
    );
    expect(await t.report()).toMatchObject({ pending: 0, delivered: t.records.length });

    await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'results' });
    await t.deliverAll();
    expect(store.applied).toHaveLength(t.records.length);

    const next = { ...t.records[0]!, title: 'Corrected title', fingerprint: 'd'.repeat(64) };
    await t.store.saveRecord(next, Date.now() + 1);
    await t.deliverAll();
    expect(store.applied.at(-1)!.record.title).toBe('Corrected title');
    expect(store.applied.at(-1)!.revision).toBeGreaterThan(store.applied[0]!.revision);
    for (const secret of Object.values(t.keys)) expect(t.logs()).not.toContain(secret);
  });

  it('asks, signed, which pages the receiver has, and trusts no other answer', async () => {
    const { handler } = receiver();
    let status = 0;
    const t = await delivering((keys) => {
      const inner = handler(keys);
      return (req, res) => (status ? res.writeHead(status).end('<html>') : inner(req, res));
    });
    const page = (digit: string, slug: string) => ({
      id: `upsc_${digit.repeat(24)}`,
      url: `https://www.upsc.gov.in/${slug}`,
      category: 'results' as const,
    });
    const pages = [page('1', 'held'), page('2', 'other')];
    expect(await t.delivery.known(pages)).toEqual(new Set([pages[0]!.id]));
    for (status of [200, 404, 500]) expect(await t.start().known(pages)).toBeNull();
    // After a failure it does not ask again at once.
    const delivery = t.start();
    expect(await delivery.known(pages)).toBeNull();
    status = 0;
    expect(await delivery.known(pages)).toBeNull();
    vi.useFakeTimers({ now: Date.now() + 16 * MINUTE, toFake: ['Date'] });
    expect(await delivery.known(pages)).toEqual(new Set([pages[0]!.id]));
    for (const secret of Object.values(t.keys)) expect(t.logs()).not.toContain(secret);
  });

  it('is applied once when the answer is lost and the record is fetched again meanwhile', async () => {
    const { store, handler } = receiver();
    let lose = true;
    const t = await delivering((keys) => {
      const inner = handler(keys);
      return (req, res) => {
        if (lose) res.end = () => res.destroy();
        inner(req, res);
      };
    });
    await t.delivery.runNextJob();
    expect(store.applied).toHaveLength(1);
    expect(await t.report()).toMatchObject({ delivered: 0 });
    const { record } = store.applied[0]!;
    const source = { ...record.source, fetchedAt: '2099-01-01T00:00:00.000Z' };
    await t.store.saveRecord({ ...record, source }, store.applied[0]!.revision);

    lose = false;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * MINUTE });
    await t.deliverAll();
    expect(store.applied).toHaveLength(t.records.length);
    expect(await t.report()).toMatchObject({
      pending: 0,
      delivered: t.records.length,
      rejected: 0,
    });
  });

  it('continues after a crash between sending and recording', async () => {
    const { store, handler } = receiver();
    const t = await delivering(handler);
    const lost = await t.store.claimDelivery(2 * MINUTE);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * MINUTE });
    const restarted = t.start();
    while (await restarted.runNextJob());
    expect(store.applied.map((m) => m.deliveryId)).toContain(lost!.id);
    expect(await t.report()).toMatchObject({ pending: 0 });
  });
});

describe('a receiver that fails', () => {
  const answer = (status: number, text = '{}', headers = {}) => {
    let calls = 0;
    const handler = () => (_req: unknown, res: any) => {
      calls++;
      res.writeHead(status, headers).end(text);
    };
    return { handler: handler as unknown as () => RequestListener, calls: () => calls };
  };

  it('gets one request, then a growing pause, and never more than the maximum', async () => {
    const down = answer(503);
    const t = await delivering(down.handler, { DELIVERY_MAX_ATTEMPTS: '2' });
    const now = Date.now();
    await t.deliverAll();
    expect(down.calls()).toBe(1);
    expect(await t.delivery.nextWorkAt()).toBeGreaterThan(now + MINUTE - 1);
    vi.useFakeTimers({ toFake: ['Date'], now });
    const pauses: number[] = [];
    for (let i = 0; i < 2 * t.records.length - 1; i++) {
      vi.setSystemTime((await t.delivery.nextWorkAt())!);
      await t.deliverAll();
      pauses.push(((await t.delivery.nextWorkAt()) ?? Infinity) - Date.now());
    }
    expect(pauses[0]).toBeGreaterThanOrEqual(4 * MINUTE);
    expect(down.calls()).toBe(2 * t.records.length);
    expect(await t.report()).toMatchObject({ pending: 0, dead: t.records.length });

    const res = await t.post('/api/v1/deliveries/retry');
    expect(body(res).data).toEqual({ requeued: t.records.length });
    expect(await t.report()).toMatchObject({ pending: t.records.length, dead: 0 });
  });

  it('waits as long as it asks', async () => {
    const t = await delivering(answer(429, '', { 'retry-after': '1800' }).handler);
    await t.deliverAll();
    expect(await t.delivery.nextWorkAt()).toBeGreaterThan(Date.now() + 29 * MINUTE);
  });

  it.each([
    ['another page', 200, '<html>Welcome</html>'],
    [
      'another delivery',
      200,
      JSON.stringify({ success: true, deliveryId: randomUUID(), result: 'CREATED' }),
    ],
    [
      'an unknown result',
      200,
      JSON.stringify({ success: true, deliveryId: randomUUID(), result: 'OK' }),
    ],
    ['an endless answer', 200, 'x'.repeat(20_000)],
  ])('is not believed when it answers with %s', async (_name, status, text) => {
    const t = await delivering(answer(status, text).handler);
    await t.deliverAll();
    const { delivered, problems } = await t.report();
    expect(delivered).toBe(0);
    expect(problems[0]).toMatchObject({ status: 'PENDING', lastError: 'BAD_ACKNOWLEDGEMENT' });
  });

  it('is not followed to another address', async () => {
    const other = answer(200);
    const elsewhere = await listen(other.handler());
    const t = await delivering(answer(307, '', { location: elsewhere }).handler);
    await t.deliverAll();
    expect(other.calls()).toBe(0);
    expect((await t.report()).problems[0]).toMatchObject({ lastError: 'HTTP_307' });
  });

  it('is not asked again about a record it rejects', async () => {
    const strict = answer(422);
    const t = await delivering(strict.handler);
    await t.deliverAll();
    expect(strict.calls()).toBe(t.records.length);
    expect(await t.report()).toMatchObject({ pending: 0, rejected: t.records.length });
    expect(body(await t.get('/api/v1/errors')).data[0]).toMatchObject({
      operation: 'DELIVERY',
      errorCode: 'HTTP_422',
    });
  });
});

describe('the receiving endpoint', () => {
  const now = () => Math.floor(Date.now() / 1000);
  async function endpoint(options: object = {}) {
    const [key, secret] = [newKey(), newKey()];
    const store = memoryStore();
    const ingest = createIngest({
      apiKeys: [key],
      signingSecrets: [secret],
      store,
      log: quiet,
      ...options,
    });
    const url = (await listen(express().use(PATH, ingest) as RequestListener)) + PATH;
    const t = setup();
    t.mock(RESULTS, 200, fixture('upsc-results.html'));
    const res = await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'results' });
    const record = body(res).data[0] as Notification;
    const send = async (
      change: {
        message?: object;
        key?: string;
        secret?: string;
        at?: number;
        id?: string;
        tamper?: string;
        path?: string;
      } = {},
    ) => {
      const id = change.id ?? randomUUID();
      const text = JSON.stringify({
        schemaVersion: 1,
        deliveryId: id,
        revision: 1,
        record,
        ...change.message,
      });
      const at = change.at ?? now();
      const hash = createHash('sha256').update(text).digest('hex');
      const signed = ['v1', at, id, 'POST', change.path ?? PATH, hash].join('\n');
      const signature = createHmac('sha256', change.secret ?? secret)
        .update(signed)
        .digest('hex');
      const answer = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${change.key ?? key}`,
          'idempotency-key': id,
          'x-extract-timestamp': String(at),
          'x-extract-signature': `v1=${signature}`,
        },
        body: change.tamper ? text.replace(record.title, change.tamper) : text,
      });
      return {
        status: answer.status,
        ...((await answer.json()) as { result?: string; error?: any }),
      };
    };
    return { key, secret, store, record, send };
  }

  it('refuses a wrong key, a wrong signature and a changed request', async () => {
    const e = await endpoint();
    for (const [change, code] of [
      [{ key: newKey() }, 'UNAUTHENTICATED'],
      [{ secret: newKey() }, 'BAD_SIGNATURE'],
      [{ tamper: 'Another title' }, 'BAD_SIGNATURE'],
      [{ path: '/api/other' }, 'BAD_SIGNATURE'],
    ] as const)
      expect(await e.send(change)).toMatchObject({ status: 401, error: { code } });
    expect(e.store.applied).toEqual([]);
  });

  it('refuses old and future requests, and answers a replay without applying it', async () => {
    const e = await endpoint();
    for (const at of [now() - 301, now() + 330])
      expect(await e.send({ at })).toMatchObject({ status: 401, error: { code: 'STALE_REQUEST' } });
    const id = randomUUID();
    expect(await e.send({ id })).toMatchObject({ status: 200, result: 'CREATED' });
    expect(await e.send({ id })).toMatchObject({ status: 200, result: 'CREATED' });
    expect(e.store.applied).toHaveLength(1);
    const other = { ...e.record, fingerprint: 'e'.repeat(64) };
    expect(await e.send({ id, message: { record: other } })).toMatchObject({ status: 409 });
  });

  it('accepts the previous secrets while they are being replaced', async () => {
    const [oldKey, oldSecret, key, secret] = [newKey(), newKey(), newKey(), newKey()];
    const both = await endpoint({ apiKeys: [key, oldKey], signingSecrets: [secret, oldSecret] });
    expect(await both.send({ key: oldKey, secret: oldSecret })).toMatchObject({ status: 200 });
    expect(await both.send({ key, secret })).toMatchObject({ status: 200 });
    const after = await endpoint({ apiKeys: [key], signingSecrets: [secret] });
    expect(await after.send({ key, secret: oldSecret })).toMatchObject({ status: 401 });
  });

  it('is closed without configuration', async () => {
    const e = await endpoint({ apiKeys: [undefined], signingSecrets: [undefined] });
    expect(await e.send()).toMatchObject({ status: 404 });
  });

  it('refuses what does not match the schema and names the field', async () => {
    const e = await endpoint();
    const { record } = e;
    for (const [message, field] of [
      [{ schemaVersion: 2 }, 'schemaVersion'],
      [{ autoPublish: true }, 'unknown field autoPublish'],
      [{ record: { ...record, title: { $ne: '' } } }, 'title'],
      [{ record: { ...record, totalVacancies: -1 } }, 'totalVacancies'],
      [{ record: { ...record, category: 'news' } }, 'category'],
      [
        { record: { ...record, importantLinks: { result: 'javascript:alert(1)' } } },
        'importantLinks',
      ],
      [
        { record: { ...record, verification: { ...record.verification, status: 'VERIFIED' } } },
        'verification',
      ],
    ] as const)
      expect(await e.send({ message })).toMatchObject({ status: 422, error: { field } });
    expect(
      await e.send({ message: { record: { ...record, title: 'x'.repeat(1_100_000) } } }),
    ).toMatchObject({ status: 413 });
    expect(e.store.applied).toEqual([]);
  });

  it('lets the sender try again after an internal failure', async () => {
    const e = await endpoint();
    const id = randomUUID();
    const working = { ...e.store };
    e.store.apply = () => {
      throw new Error('database away');
    };
    expect(await e.send({ id })).toMatchObject({ status: 500, error: { code: 'INTERNAL_ERROR' } });
    e.store.apply = working.apply;
    expect(await e.send({ id })).toMatchObject({ status: 200, result: 'CREATED' });
  });
});
