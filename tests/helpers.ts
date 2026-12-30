import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import pg from 'pg';
import request from 'supertest';
import { afterAll, inject } from 'vitest';
import { MockAgent } from 'undici';
import { createApp } from '../src/app.ts';
import { loadEnv } from '../src/config/env.ts';
import type Anthropic from '@anthropic-ai/sdk';
import { AiService } from '../src/services/ai.service.ts';
import { createPool, migrate, type Database } from '../src/services/database.ts';
import { ExtractionService } from '../src/services/extraction.service.ts';
import { HttpService } from '../src/services/http.service.ts';
import { Scheduler } from '../src/services/scheduler.service.ts';
import { Store } from '../src/services/store.service.ts';
import { createLogger } from '../src/utils/logger.ts';

export const newKey = () => randomBytes(32).toString('base64url');
export const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

export const UPSC = 'https://www.upsc.gov.in';
export const HTML = { headers: { 'content-type': 'text/html; charset=utf-8' } };

const silent = { error: () => {} };
/** The address of a schema of its own in the test database, or of a new SQLite file. */
export function newDatabase(): string {
  const base = inject('databaseUrl');
  if (base.startsWith('sqlite:')) return `${base}/${randomBytes(8).toString('hex')}.db`;
  const url = new URL(base);
  url.searchParams.set('options', `-csearch_path=t_${randomBytes(8).toString('hex')}`);
  return url.href;
}
/** Its schema exists, without any tables. */
export async function emptyDatabase(url: string): Promise<Database> {
  if (url.startsWith('sqlite:')) return createPool(url, silent);
  const schema = /search_path=(\w+)/.exec(decodeURIComponent(url))![1]!;
  const admin = new pg.Client(inject('databaseUrl'));
  await admin.connect();
  await admin.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await admin.end();
  return createPool(url, silent);
}
// Windows cannot delete the SQLite files while they are open.
const opened: Database[] = [];
afterAll(() => Promise.allSettled(opened.map((pool) => pool.end())));

async function prepare(url: string): Promise<Database> {
  const pool = await emptyDatabase(url);
  opened.push(pool);
  await migrate(pool);
  return pool;
}
/** Migrates before the first query, so that tests can create a service without waiting for it. */
export function openDatabase(url: string): Database {
  let ready: Promise<Database> | undefined;
  const pool = () => (ready ??= prepare(url));
  return {
    query: async (sql, args) => (await pool()).query(sql, args),
    connect: async () => (await pool()).connect(),
    end: async () => (await pool()).end(),
  };
}

/** The whole service with real HTTP routing, over mocked sources. Unmocked requests fail. */
export function setup(overrides: Record<string, string> = {}, ai?: Anthropic, aiAgent?: MockAgent) {
  const key = newKey();
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: newDatabase(),
    PDF_EXTRACTION: 'false',
    API_KEY: key,
    MAX_RETRIES: '0',
    RATE_LIMIT_MAX_REQUESTS: '1000',
    ENABLE_OFFICIAL_SOURCES: 'true',
    PERMISSION_CONFIRMED_SOURCES: 'upsc',
    DISABLED_SOURCES: 'gssc',
    AUTO_REFRESH: 'false',
    OPERATING_HOURS: '0-24',
    BACKLOG_PACING: 'false',
    ...overrides,
  });
  const agent = new MockAgent();
  agent.disableNetConnect();
  const chunks: string[] = [];
  const sink = new PassThrough();
  sink.on('data', (c: Buffer) => chunks.push(c.toString()));
  const log = createLogger(env, sink);
  const store = new Store(env, silent, openDatabase(env.DATABASE_URL));
  const http = new HttpService(env, new AbortController().signal, store, agent);
  const service = new ExtractionService(
    env,
    http,
    store,
    new AiService(env, store, log, new AbortController().signal, {
      client: ai,
      dispatcher: aiAgent,
    }),
    log,
  );
  /** Not started: tests run queued work explicitly with `drain`. */
  const drain = async () => {
    let jobs = 0;
    while (await service.runNextJob()) jobs++;
    return jobs;
  };
  const app = createApp(env, service, log);
  const authorization = `Bearer ${key}`;
  return {
    key,
    env,
    log,
    agent,
    http,
    store,
    service,
    scheduler: new Scheduler(service.sourceWork, log),
    drain,
    app,
    logs: () => chunks.join(''),
    get: (path: string) => request(app).get(path).set('authorization', authorization),
    post: (path: string, body: object = {}) =>
      request(app).post(path).set('authorization', authorization).send(body),
    mock: (
      path: string,
      status: number,
      body: string | Buffer = '',
      options: object = HTML,
      origin = UPSC,
    ) => agent.get(origin).intercept({ path, method: 'GET' }).reply(status, body, options),
  };
}

export type Body = {
  data: any;
  error: { code: string; message: string };
  meta: Record<string, any>;
  requestId: string;
};
export const body = (res: { body: unknown }) => res.body as Body;
