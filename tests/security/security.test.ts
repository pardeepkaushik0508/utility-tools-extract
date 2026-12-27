import type { LookupAddress } from 'node:dns';
import zlib from 'node:zlib';
import request from 'supertest';
import { Agent } from 'undici';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.ts';
import { SOURCES } from '../../src/config/sources.ts';
import { clean, parseMarkup, resolveUrl } from '../../src/extractors/html.ts';
import { createSafeLookup, isPublicAddress } from '../../src/security/network-guard.ts';
import { assertAllowedUrl } from '../../src/security/url-guard.ts';
import { HttpService } from '../../src/services/http.service.ts';
import { body, fixture, HTML, newKey, setup, UPSC } from '../helpers.ts';

const upsc = SOURCES.find((s) => s.id === 'upsc')!;
const PAGE = '/active-examinations/';
const extract = { sourceId: 'upsc', category: 'exam_notifications' };

describe('authentication', () => {
  const PROTECTED = [
    'status',
    'sources',
    'sources/upsc/status',
    'notifications',
    'notifications/x',
    'categories',
    'statistics',
    'unknown',
  ];

  it.each(PROTECTED)('protects /api/v1/%s', async (path) => {
    const res = await request(setup().app).get(`/api/v1/${path}`);
    expect([res.status, body(res).error.code]).toEqual([401, 'UNAUTHENTICATED']);
  });

  it('protects every POST endpoint', async () => {
    const { app } = setup();
    for (const path of ['extract', 'sync', 'signals', 'sources/upsc/test']) {
      expect((await request(app).post(`/api/v1/${path}`).send({})).status).toBe(401);
    }
  });

  it('refuses wrong and malformed credentials, and keys in the query string', async () => {
    const t = setup({ AUTH_FAILURE_MAX: '100' });
    for (const value of [
      `Bearer ${newKey()}`,
      'Bearer ',
      t.key,
      `Basic ${t.key}`,
      `Bearer ${t.key}x`,
      `Bearer ${t.key} `.repeat(2),
    ]) {
      expect((await request(t.app).get('/api/v1/status').set('authorization', value)).status).toBe(
        401,
      );
    }
    expect((await request(t.app).get(`/api/v1/status?api_key=${t.key}`)).status).toBe(401);
  });

  it('accepts the previous key during rotation', async () => {
    const previous = newKey();
    const { app } = setup({ API_KEY_PREVIOUS: previous });
    expect(
      (await request(app).get('/api/v1/status').set('authorization', `Bearer ${previous}`)).status,
    ).toBe(200);
  });

  it('throttles failures without locking out the valid key', async () => {
    const t = setup({ AUTH_FAILURE_MAX: '2' });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await request(t.app).get('/api/v1/status')).status);
    expect(codes).toEqual([401, 401, 429]);
    expect((await t.get('/api/v1/status')).status).toBe(200);
  });

  it('limits authenticated requests', async () => {
    const t = setup({ RATE_LIMIT_MAX_REQUESTS: '2' });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await t.get('/api/v1/status')).status);
    expect(codes).toEqual([200, 200, 429]);
  });
});

describe('request validation', () => {
  it.each([
    { url: 'https://example.com' },
    { headers: { cookie: 'x' } },
    { proxy: 'http://x' },
    { limit: 101 },
    { limit: 0 },
    { limit: '5' },
    { category: 'nonsense' },
    { sourceId: '../etc' },
    { sourceId: '__proto__' },
  ])('refuses %j', async (extra) => {
    const res = await setup().post('/api/v1/extract', { ...extract, ...extra });
    expect([res.status, body(res).error.code]).toEqual([400, 'INVALID_REQUEST']);
  });

  it('refuses bad JSON, oversized, missing and non-JSON bodies', async () => {
    const t = setup();
    const send = async (type: string, data: string) =>
      (await t.post('/api/v1/extract').set('content-type', type).send(data)).status;
    expect(await send('application/json', '{bad')).toBe(400);
    expect(await send('application/json', JSON.stringify({ a: 'x'.repeat(200_000) }))).toBe(413);
    expect(await send('text/plain', JSON.stringify(extract))).toBe(400);
    expect((await t.post('/api/v1/extract')).status).toBe(400);
  });

  it('refuses unknown query fields, other methods and unknown paths', async () => {
    const t = setup();
    expect((await t.get('/api/v1/notifications?url=http://x')).status).toBe(400);
    expect((await t.get('/api/v1/notifications?limit=1&limit=2')).status).toBe(400);
    const wrong = await t.get('/api/v1/extract');
    expect([wrong.status, wrong.headers.allow]).toEqual([405, 'POST']);
    expect((await t.get('/api/v1/proxy')).status).toBe(404);
  });

  it('sends security headers and no CORS or framework headers', async () => {
    const { headers } = await setup().get('/api/v1/status').set('origin', 'https://evil.example');
    expect(headers['content-security-policy']).toContain("default-src 'none'");
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['strict-transport-security']).toBeDefined();
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['access-control-allow-origin']).toBeUndefined();
    expect(headers['x-powered-by']).toBeUndefined();
  });
});

describe('outbound URL guard', () => {
  it('accepts approved pages', () => {
    expect(assertAllowedUrl(upsc, UPSC + PAGE).pathname).toBe(PAGE);
  });

  it.each([
    'http://www.upsc.gov.in/active-examinations/',
    'https://upsc.gov.in/active-examinations/',
    'https://www.upsc.gov.in.evil.example/active-examinations/',
    'https://evil.example/active-examinations/',
    'https://www.upsc.gov.in:8443/active-examinations/',
    'https://user:pass@www.upsc.gov.in/active-examinations/',
    'https://www.upsc.gov.in@evil.example/active-examinations/',
    'https://www.upsc.gov.in/active-examinations/?next=1',
    'https://www.upsc.gov.in/active-examinations/../admin/',
    'https://www.upsc.gov.in/active-examinations/%2e%2e/admin/',
    'https://www.upsc.gov.in/active-examinations/%2e%2e%2fadmin/',
    'https://www.upsc.gov.in/',
    'https://127.0.0.1/active-examinations/',
    'https://[::1]/active-examinations/',
    'https://localhost/active-examinations/',
    'https://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
    'ftp://www.upsc.gov.in/active-examinations/',
    'not a url',
  ])('refuses %s', (url) => {
    expect(() => assertAllowedUrl(upsc, url)).toThrow(/refused/);
  });
});

describe('network guard', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '192.0.2.1',
    '198.18.0.1',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '64:ff9b::7f00:1',
    '2001:db8::1',
    '2002:7f00:1::',
    '2001::1',
    'localhost',
    '',
  ])('refuses %s', (ip) => expect(isPublicAddress(ip)).toBe(false));

  it.each(['8.8.8.8', '172.32.0.1', '2404:6800:4007::1', '2606:4700::1111'])('allows %s', (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );

  const lookup = (addresses: LookupAddress[], all = true) =>
    new Promise<unknown>((resolve, reject) =>
      createSafeLookup((_h, cb) => cb(null, addresses))('host', { all }, (err, result) =>
        err ? reject(err) : resolve(result),
      ),
    );

  it('refuses mixed and empty answers, and returns exactly the validated ones', async () => {
    const good = { address: '8.8.8.8', family: 4 };
    await expect(lookup([good, { address: '127.0.0.1', family: 4 }])).rejects.toThrow(/non-public/);
    await expect(lookup([])).rejects.toThrow(/no addresses/);
    await expect(lookup([good])).resolves.toEqual([good]);
    await expect(lookup([good], false)).resolves.toBe('8.8.8.8');
  });

  it('stops a real client from connecting when an approved name resolves to loopback', async () => {
    const { env, store } = setup();
    const agent = new Agent({
      connect: {
        lookup: createSafeLookup((_h, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }])),
      },
    });
    const http = new HttpService(env, new AbortController().signal, store, agent);
    await expect(http.fetchPage(upsc, UPSC + PAGE)).rejects.toMatchObject({
      code: 'BLOCKED_DESTINATION',
    });
    await http.close();
  });
});

describe('upstream responses', () => {
  const fetchWith = (status: number, data: string | Buffer, headers: object, env = {}) => {
    const t = setup(env);
    t.mock(PAGE, status, data, { headers });
    return t.http.fetchPage(upsc, UPSC + PAGE);
  };
  const html = HTML.headers;

  it.each([
    'http://www.upsc.gov.in/active-examinations/',
    'https://evil.example/active-examinations/',
    'http://169.254.169.254/',
    '//evil.example/',
    '/admin/',
    'javascript:alert(1)',
  ])('refuses a redirect to %s', async (location) => {
    await expect(fetchWith(302, '', { location })).rejects.toMatchObject({
      code: 'BLOCKED_DESTINATION',
    });
  });

  it('follows an approved redirect but not a loop', async () => {
    const t = setup();
    t.mock(PAGE, 301, '', { headers: { location: '/active-examinations/moved/' } });
    t.mock('/active-examinations/moved/', 200, 'ok');
    await expect(t.http.fetchPage(upsc, UPSC + PAGE)).resolves.toMatchObject({ body: 'ok' });
    t.agent
      .get(UPSC)
      .intercept({ path: PAGE })
      .reply(302, '', { headers: { location: PAGE } })
      .persist();
    await expect(t.http.fetchPage(upsc, UPSC + PAGE)).rejects.toMatchObject({
      code: 'BLOCKED_DESTINATION',
    });
  });

  it('refuses unexpected types, binary data and unknown encodings', async () => {
    const bad = { code: 'SOURCE_BAD_RESPONSE' };
    await expect(
      fetchWith(200, '%PDF-1.7', { 'content-type': 'application/pdf' }),
    ).rejects.toMatchObject(bad);
    await expect(fetchWith(200, 'x', {})).rejects.toMatchObject(bad);
    await expect(fetchWith(200, Buffer.from([60, 0, 1]), html)).rejects.toMatchObject(bad);
    await expect(
      fetchWith(200, 'x', { ...html, 'content-encoding': 'gzip, gzip' }),
    ).rejects.toMatchObject(bad);
  });

  it('enforces the size limit before and after decompression', async () => {
    const env = { MAX_HTML_BYTES: '10000' };
    const bomb = 'a'.repeat(5_000_000);
    await expect(fetchWith(200, 'a'.repeat(10_001), html, env)).rejects.toThrow(/too large/);
    await expect(fetchWith(200, 'a', { ...html, 'content-length': '99999' }, env)).rejects.toThrow(
      /too large/,
    );
    for (const [encoding, data] of [
      ['gzip', zlib.gzipSync(bomb)],
      ['br', zlib.brotliCompressSync(bomb)],
    ] as const) {
      expect(data.length).toBeLessThan(10_000);
      await expect(
        fetchWith(200, data, { ...html, 'content-encoding': encoding }, env),
      ).rejects.toThrow(/size limit/);
    }
    await expect(
      fetchWith(200, zlib.gzipSync('fine'), { ...html, 'content-encoding': 'gzip' }, env),
    ).resolves.toMatchObject({ body: 'fine' });
  });
});

describe('untrusted markup', () => {
  it('refuses markup deep or large enough to exhaust the parser helpers', () => {
    expect(() => parseMarkup('<div>'.repeat(100_000))).toThrow(/safe limits/);
    expect(() => parseMarkup('<b>a'.repeat(150_000))).toThrow(/safe limits/);
    expect(() => parseMarkup('<a>'.repeat(5000), true)).toThrow(/safe limits/);
  });

  it('drops active content and hidden control characters', () => {
    const $ = parseMarkup(
      '<p>a<script>x</script><style>y</style><iframe>z</iframe><svg><text>w</text></svg></p>',
    );
    expect($('p').text()).toBe('a');
    expect(clean('a\u202eb\u200bc\u0000\n d')).toBe('abc d');
  });

  it('keeps only http(s) links', () => {
    for (const href of [
      'javascript:alert(1)',
      'data:text/html,x',
      'file:///etc/passwd',
      'https://u:p@x.gov.in/',
      undefined,
    ]) {
      expect(resolveUrl(href, UPSC)).toBeNull();
    }
    expect(resolveUrl('/a', UPSC)).toBe(`${UPSC}/a`);
  });
});

describe('secrets', () => {
  it('never logs credentials, query strings or request headers', async () => {
    const t = setup();
    t.mock(PAGE, 200, fixture('upsc-exams.html'));
    await t.post('/api/v1/extract', extract).set('cookie', 'session=cookie-value');
    await request(t.app)
      .get(`/api/v1/status?token=${t.key}`)
      .set('authorization', 'Bearer wrong-credential');
    const logs = t.logs();
    expect(logs).toContain('"operation":"request"');
    for (const secret of [t.key, 'wrong-credential', 'cookie-value', 'token='])
      expect(logs).not.toContain(secret);
  });

  it('hides internal errors from clients and scrubs them in logs', async () => {
    const t = setup();
    t.service.statistics = () => {
      throw new Error(`boom ${t.key} at C:/secret/path`);
    };
    const res = await t.get('/api/v1/statistics');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/boom|secret/);
    expect(t.logs()).toContain('boom [REDACTED]');
    expect(t.logs()).not.toContain(t.key);
  });
});

describe('environment', () => {
  const key = newKey();
  const DATABASE_URL = 'postgresql://user:secret-pw@db.example/extract';

  it('defaults to every source disabled', () => {
    expect(loadEnv({ API_KEY: key, DATABASE_URL })).toMatchObject({
      ENABLE_OFFICIAL_SOURCES: false,
      ENABLE_SECONDARY_SOURCES: false,
      PERMISSION_CONFIRMED_SOURCES: [],
    });
  });

  it.each([
    ['API_KEY', {}],
    ['API_KEY', { API_KEY: 'short' }],
    ['API_KEY', { API_KEY: 'a'.repeat(43) }],
    ['API_KEY_PREVIOUS', { API_KEY: key, API_KEY_PREVIOUS: key }],
    ['PORT', { API_KEY: key, PORT: 'abc' }],
    ['MAX_RECORDS_PER_REQUEST', { API_KEY: key, MAX_RECORDS_PER_REQUEST: '1000' }],
    ['ENABLE_OFFICIAL_SOURCES', { API_KEY: key, ENABLE_OFFICIAL_SOURCES: 'yes' }],
    [
      'PERMISSION_CONFIRMED_SOURCES',
      { API_KEY: key, PERMISSION_CONFIRMED_SOURCES: 'sarkariresult-com' },
    ],
  ])('refuses a bad %s without printing it', (name, raw) => {
    let message = '';
    try {
      loadEnv({ DATABASE_URL, ...raw });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(name);
    expect(message).not.toContain(key);
    expect(message).not.toContain('secret-pw');
  });

  it.each([
    'http://utilitytools.example/in',
    'https://127.0.0.1/in',
    'https://[::1]/in',
    'https://localhost/in',
    'https://user:pw@utilitytools.example/in',
    'https://utilitytools.example:8443/in',
    'https://utilitytools.example/in?next=x',
  ])('refuses to deliver to %s', (DELIVERY_URL) => {
    const env = {
      API_KEY: key,
      DATABASE_URL,
      DELIVERY_API_KEY: newKey(),
      DELIVERY_SIGNING_SECRET: newKey(),
    };
    expect(() => loadEnv({ ...env, DELIVERY_URL })).toThrow('DELIVERY_URL');
    expect(loadEnv({ ...env, DELIVERY_URL: 'https://utilitytools.example/in' })).toBeDefined();
    expect(() => loadEnv({ ...env, DELIVERY_URL: '' })).toThrow('belong together');
    expect(() => loadEnv({ ...env, DELIVERY_API_KEY: key })).toThrow('DELIVERY');
  });
});
