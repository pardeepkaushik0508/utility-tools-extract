import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import request from 'supertest';
import { MockAgent } from 'undici';
import { createApp } from '../src/app.ts';
import { loadEnv } from '../src/config/env.ts';
import type Anthropic from '@anthropic-ai/sdk';
import { AiService } from '../src/services/ai.service.ts';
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

/** The whole service with real HTTP routing, over mocked sources. Unmocked requests fail. */
export function setup(overrides: Record<string, string> = {}, ai?: Anthropic) {
  const key = newKey();
  const env = loadEnv({
    NODE_ENV: 'test',
    STATE_FILE: ':memory:',
    API_KEY: key,
    MAX_RETRIES: '0',
    RATE_LIMIT_MAX_REQUESTS: '1000',
    ENABLE_OFFICIAL_SOURCES: 'true',
    PERMISSION_CONFIRMED_SOURCES: 'upsc',
    ...overrides,
  });
  const agent = new MockAgent();
  agent.disableNetConnect();
  const chunks: string[] = [];
  const sink = new PassThrough();
  sink.on('data', (c: Buffer) => chunks.push(c.toString()));
  const log = createLogger(env, sink);
  const store = new Store(env);
  const http = new HttpService(env, new AbortController().signal, store, agent);
  const service = new ExtractionService(env, http, store, new AiService(env, store, log, ai), log);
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
    agent,
    http,
    store,
    service,
    scheduler: new Scheduler(service, log),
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
