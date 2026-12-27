import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockAgent } from 'undici';
import { AiService, AiUnavailable } from '../../src/services/ai.service.ts';
import { newDatabase, setup } from '../helpers.ts';

const KEYS = {
  GROQ_API_KEY: 'gsk_test-groq-key-0000000000',
  GEMINI_API_KEY: 'test-gemini-key-0000000000',
  OPENROUTER_API_KEY: 'sk-or-test-key-0000000000',
};
const ORIGINS = {
  groq: ['https://api.groq.com', '/openai/v1/chat/completions'],
  gemini: ['https://generativelanguage.googleapis.com', /^\/v1beta\/models\/.+:generateContent$/],
  openrouter: ['https://openrouter.ai', '/api/v1/chat/completions'],
} as const;
type Id = keyof typeof ORIGINS;

const TEXT = 'Salary: Rs 44,900 per month\nClosing date for form: 6 May 2099';
const SALARY = {
  field: 'salary',
  value: 'Rs 44,900 per month',
  quote: 'Salary: Rs 44,900 per month',
};
const CLOSING = {
  field: 'date.applicationEnd',
  value: '6 May 2099',
  quote: 'Closing date for form: 6 May 2099',
};
const facts = (...list: object[]) => JSON.stringify({ category: 'latest_jobs', facts: list });
const envelope = (id: Id, text: string) =>
  id === 'gemini'
    ? {
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
        usageMetadata: { totalTokenCount: 700 },
      }
    : {
        choices: [{ finish_reason: 'stop', message: { content: text } }],
        usage: { total_tokens: 700 },
      };

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanups.splice(0)) await c();
});

function start(
  env: Record<string, string> = KEYS,
  client?: Anthropic,
  DATABASE_URL = newDatabase(),
) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const t = setup({
    DATABASE_URL,
    GROQ_MODELS: 'g1',
    GEMINI_MODELS: 'm1',
    OPENROUTER_MODELS: 'o1',
    ...env,
  });
  const ai = new AiService(t.env, t.store, silent, new AbortController().signal, {
    client,
    dispatcher: agent,
  });
  const calls: { id: Id; path: string; headers: Record<string, string>; body: any }[] = [];
  const reply = (id: Id, status: number, body: object | string, headers = {}) =>
    agent
      .get(ORIGINS[id][0])
      .intercept({ path: ORIGINS[id][1], method: 'POST' })
      .reply(
        status,
        (opts) => {
          calls.push({
            id,
            path: opts.path,
            headers: opts.headers as Record<string, string>,
            body: JSON.parse(opts.body as string),
          });
          return body;
        },
        { headers },
      );
  const answers = (id: Id, text: string) => reply(id, 200, envelope(id, text));
  cleanups.push(() => t.store.close());
  return { ...t, ai, reply, answers, calls, asked: () => calls.map((c) => c.id) };
}
const silent = { info() {}, warn() {}, error() {} } as never;
const found = async (t: ReturnType<typeof start>) => (await t.ai.known(TEXT))?.facts;

describe('AI providers', () => {
  it('confirms what two providers found and keeps what only one found unconfirmed', async () => {
    const t = start();
    t.answers('groq', facts(SALARY, CLOSING));
    t.answers('gemini', facts({ ...CLOSING, value: '6 May 2099' }));
    await t.ai.read(TEXT);
    expect(t.asked()).toEqual(['groq', 'gemini']);
    expect(await found(t)).toMatchObject([
      { field: 'salary', confirmed: false },
      { field: 'date.applicationEnd', confirmed: true },
    ]);
    // Read once: the answer is stored, whoever gave it.
    await t.ai.read(TEXT);
    expect(t.calls).toHaveLength(2);
    const [groq, gemini] = t.calls;
    expect(groq!.body.response_format.json_schema.strict).toBe(true);
    expect(gemini!.path).not.toContain(KEYS.GEMINI_API_KEY);
    for (const [call, key] of [
      [groq!, KEYS.GROQ_API_KEY],
      [gemini!, KEYS.GEMINI_API_KEY],
    ] as const) {
      const sent = JSON.stringify(call);
      expect(sent).toContain(key);
      for (const other of Object.values(KEYS)) if (other !== key) expect(sent).not.toContain(other);
    }
  });

  it('falls back in order when a provider is limited, down or makes things up', async () => {
    const t = start();
    t.reply('groq', 429, { error: { message: 'Rate limit reached. Please try again in 2m3s.' } });
    t.answers('gemini', facts({ field: 'salary', value: 'Rs 99', quote: 'Salary: Rs 99' }));
    t.answers('openrouter', facts(SALARY));
    await t.ai.read(TEXT);
    expect(t.asked()).toEqual(['groq', 'gemini', 'openrouter']);
    expect(await found(t)).toMatchObject([{ field: 'salary' }]);
    // Never a route that costs money.
    expect(t.calls[2]!.body.provider.max_price).toEqual({ prompt: 0, completion: 0 });
    const report = await t.ai.report();
    expect(report[0]!.problems[0]).toMatchObject({ id: 'groq/g1', lastError: 'RATE: HTTP 429' });
  });

  it('asks the paid provider only when no other could answer', async () => {
    const parse = vi.fn<(request: any) => Promise<object>>(() =>
      Promise.resolve({
        stop_reason: 'end_turn',
        parsed_output: JSON.parse(facts(SALARY)),
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    const client = { beta: { messages: { parse } } } as unknown as Anthropic;
    const t = start(KEYS, client);
    t.answers('groq', facts(SALARY));
    t.reply('gemini', 503, {});
    t.reply('openrouter', 503, {});
    await t.ai.read(TEXT);
    expect(parse).not.toHaveBeenCalled();

    const u = start({ GROQ_API_KEY: KEYS.GROQ_API_KEY }, client);
    u.reply('groq', 401, {});
    await u.ai.read(TEXT);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0]![0]).toMatchObject({ model: 'claude-haiku-5-5' });
    expect(parse.mock.calls[0]![0]).not.toHaveProperty('fallbacks');
  });

  it('remembers pauses and the daily limit across restarts', async () => {
    const DATABASE_URL = newDatabase();
    const first = start({ GROQ_API_KEY: KEYS.GROQ_API_KEY }, undefined, DATABASE_URL);
    first.reply(
      'groq',
      429,
      { error: { message: 'Limit on requests per day' } },
      { 'retry-after': '7200' },
    );
    const err = await first.ai.read(TEXT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiUnavailable);
    expect((err as AiUnavailable).retryAt).toBeGreaterThan(Date.now() + 7_000_000);

    const second = start({ GROQ_API_KEY: KEYS.GROQ_API_KEY }, undefined, DATABASE_URL);
    await expect(second.ai.read(TEXT)).rejects.toBeInstanceOf(AiUnavailable);
    expect(second.calls).toHaveLength(0);
  });

  it('counts a call before it is made and never goes over the daily limit', async () => {
    const t = start();
    const limits = { requests: 5, tokens: 0 };
    const granted = await Promise.all(
      Array.from({ length: 12 }, () => t.store.reserveAiUse('groq', '2099-01-01', 10, limits)),
    );
    expect(granted.filter(Boolean)).toHaveLength(5);
    expect(await t.store.reserveAiUse('groq', '2099-01-02', 10, limits)).toBe(true);
    const byTokens = { requests: 100, tokens: 25 };
    expect(await t.store.reserveAiUse('gemini', '2099-01-01', 20, byTokens)).toBe(true);
    expect(await t.store.reserveAiUse('gemini', '2099-01-01', 20, byTokens)).toBe(false);
  });

  it('skips a provider whose limit the text exceeds', async () => {
    const t = start();
    const long = `${TEXT}\n${'नौकरी '.repeat(3000)}`;
    t.answers('gemini', facts(SALARY));
    t.answers('openrouter', facts(SALARY));
    await t.ai.read(long);
    expect(t.asked()).toEqual(['gemini', 'openrouter']);
  });

  it('shows no key in reports or errors', async () => {
    const t = start();
    for (const id of ['groq', 'gemini', 'openrouter'] as const)
      t.reply(id, 401, {
        error: { message: `Incorrect API key ${Object.values(KEYS).join(' ')}` },
      });
    await expect(t.ai.read(TEXT)).rejects.toBeInstanceOf(AiUnavailable);
    const report = JSON.stringify(await t.ai.report());
    for (const key of Object.values(KEYS)) expect(report).not.toContain(key);
  });
});
