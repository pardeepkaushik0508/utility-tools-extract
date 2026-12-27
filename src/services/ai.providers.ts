import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { request, type Dispatcher } from 'undici';
import { z } from 'zod';
import type { AI_PROVIDER_IDS, Env } from '../config/env.ts';
import { pageFacts } from '../extractors/facts.extractor.ts';

export type ProviderId = (typeof AI_PROVIDER_IDS)[number];

/**
 * QUOTA and RATE: the account's limits. AUTH and MODEL: someone has to change the configuration.
 * INVALID: the answer cannot be used. TOO_LARGE: another provider may take the text.
 */
export type ProviderErrorKind =
  'QUOTA' | 'RATE' | 'AUTH' | 'MODEL' | 'BUSY' | 'INVALID' | 'TOO_LARGE';
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  /** What the provider asked for; 0 when it named no time. */
  readonly waitMs: number;
  constructor(kind: ProviderErrorKind, message: string, waitMs = 0) {
    super(message);
    this.kind = kind;
    this.waitMs = waitMs;
  }
}

export interface Question {
  model: string;
  system: string;
  text: string;
}
export interface Answer {
  /** Unchecked; the caller validates it. */
  value: unknown;
  tokens: number;
}
export interface Provider {
  id: ProviderId;
  models: string[];
  /** Kept below the free tiers, which UtilityTools may be using with the same keys. 0 is no limit. */
  dailyRequests: number;
  dailyTokens: number;
  /** Longest question it takes, answer included. */
  maxTokens: number;
  ask(question: Question): Promise<Answer>;
}

const MAX_OUTPUT = 8192;
const MAX_BODY_BYTES = 1_000_000;
const TIMEOUT_MS = 120_000;
const { $schema: _, ...SCHEMA } = z.toJSONSchema(pageFacts);
void _;
/** Room an answer needs at least. */
const MIN_OUTPUT = 1500;

/** On the high side: about 3.6 characters each in English, close to one in Devanagari. */
export function tokensOf(text: string): number {
  const other = text.replace(/[\x20-\x7e\s]/g, '').length;
  return Math.ceil((text.length - other) / 3.6 + other / 1.2);
}

/** What a question takes of a provider's limit, counting the schema and the shortest useful answer. */
export const sizeOf = (system: string, text: string) =>
  tokensOf(system + text + JSON.stringify(SCHEMA)) + MIN_OUTPUT;

/** "1h2m3.5s", "14m24s", "870ms" in milliseconds. */
function duration(text = ''): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?$/.exec(text.trim());
  if (!m) return 0;
  const [h, min, s, ms] = m.slice(1).map((v) => Number(v ?? 0)) as [number, number, number, number];
  return ((h * 60 + min) * 60 + s) * 1000 + ms;
}

function failure(status: number, body: unknown, retryAfter: string | undefined): ProviderError {
  const error = (body as { error?: { code?: unknown } } | null)?.error;
  const all = JSON.stringify(error ?? '');
  const wait =
    Number(retryAfter) * 1000 ||
    duration(/"retryDelay":"([^"]+)"/.exec(all)?.[1]) ||
    duration(/(?:try again|retry) in ([\dhms.]+?)\.?(?:\s|"|$)/i.exec(all)?.[1]);
  // The provider's own words stay out: they can repeat parts of the request.
  const message = `HTTP ${status}`;
  if (status === 429)
    return new ProviderError(
      /per ?day|daily|\b[TR]PD\b/i.test(all) ? 'QUOTA' : 'RATE',
      message,
      wait,
    );
  if (status === 402) return new ProviderError('QUOTA', message, wait);
  if (status === 413) return new ProviderError('TOO_LARGE', message);
  if (status === 404 || /model_(?:not_found|decommissioned|permission)/.test(all))
    return new ProviderError('MODEL', message);
  if (status === 401 || status === 403 || /API_KEY_INVALID/.test(all))
    return new ProviderError('AUTH', message);
  if (status === 408 || status >= 498) return new ProviderError('BUSY', message);
  return new ProviderError('INVALID', message);
}

async function post(
  url: string,
  headers: Record<string, string>,
  body: object,
  { shutdown, dispatcher }: Connection,
): Promise<unknown> {
  let status: number;
  let retryAfter: string | undefined;
  let text = '';
  try {
    // Redirects are not followed: the key would go to another address.
    const res = await request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), shutdown]),
      headersTimeout: TIMEOUT_MS,
      bodyTimeout: TIMEOUT_MS,
      ...(dispatcher && { dispatcher }),
    });
    status = res.statusCode;
    retryAfter = res.headers['retry-after']?.toString();
    for await (const chunk of res.body.setEncoding('utf8') as AsyncIterable<string>) {
      text += chunk;
      if (text.length > MAX_BODY_BYTES) throw new Error('too long');
    }
  } catch {
    throw new ProviderError('BUSY', 'no complete answer');
  }
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    if (status === 200) throw new ProviderError('INVALID', 'the answer is not JSON');
  }
  // OpenRouter reports a failure behind it inside a 200 answer.
  const inner = (data as { error?: { code?: unknown } } | null)?.error;
  if (status !== 200 || inner)
    throw failure(status === 200 ? Number(inner!.code) || 502 : status, data, retryAfter);
  return data;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  } catch {
    throw new ProviderError('INVALID', 'the answer is not JSON');
  }
}

interface Connection {
  shutdown: AbortSignal;
  dispatcher?: Dispatcher | undefined;
}

const chat = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({ content: z.string().nullish() }),
      }),
    )
    .min(1),
  usage: z.object({ total_tokens: z.number() }).nullish(),
});
function chatAnswer(data: unknown): Answer {
  const parsed = chat.safeParse(data);
  if (!parsed.success) throw new ProviderError('INVALID', 'unexpected answer');
  const { choices, usage } = parsed.data;
  if (choices[0]!.finish_reason === 'length')
    throw new ProviderError('INVALID', 'the answer was cut off');
  return { value: parse(choices[0]!.message.content ?? ''), tokens: usage?.total_tokens ?? 0 };
}
const chatBody = ({ model, system, text }: Question) => ({
  model,
  messages: [
    { role: 'system', content: system },
    { role: 'user', content: text },
  ],
  temperature: 0,
  response_format: {
    type: 'json_schema',
    json_schema: { name: 'facts', strict: true, schema: SCHEMA },
  },
});

const geminiAnswer = z.object({
  candidates: z
    .array(
      z.object({
        finishReason: z.string().nullish(),
        content: z
          .object({
            parts: z
              .array(z.object({ text: z.string().nullish(), thought: z.boolean().nullish() }))
              .nullish(),
          })
          .nullish(),
      }),
    )
    .min(1),
  usageMetadata: z.object({ totalTokenCount: z.number().nullish() }).nullish(),
});

function anthropicError(err: unknown): unknown {
  if (!(err instanceof Anthropic.APIError)) return err;
  // The SDK types a lost connection as an API error without a status.
  if (err.status === undefined) return new ProviderError('BUSY', 'no complete answer');
  const wait = Number((err.headers as Headers | undefined)?.get?.('retry-after')) * 1000 || 0;
  const message = `HTTP ${err.status}`;
  if (err instanceof Anthropic.RateLimitError) return new ProviderError('RATE', message, wait);
  if (
    err instanceof Anthropic.AuthenticationError ||
    err instanceof Anthropic.PermissionDeniedError
  )
    return new ProviderError('AUTH', message);
  if (err instanceof Anthropic.NotFoundError) return new ProviderError('MODEL', message);
  if (err.status === 413) return new ProviderError('TOO_LARGE', message);
  return new ProviderError(err.status >= 500 ? 'BUSY' : 'INVALID', message, wait);
}

/** The providers that have a key, in the configured order. Keys are only ever sent to their owner. */
export function createProviders(
  env: Env,
  connection: Connection,
  anthropicClient?: Anthropic,
): Provider[] {
  const { GROQ_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, ANTHROPIC_API_KEY } = env;
  const available: Partial<Record<ProviderId, Provider>> = {};
  if (GROQ_API_KEY)
    available.groq = {
      id: 'groq',
      models: env.GROQ_MODELS,
      dailyRequests: 150,
      dailyTokens: 150_000,
      maxTokens: 8000, // Its free tier's limit per minute.
      ask: async (q) =>
        chatAnswer(
          await post(
            'https://api.groq.com/openai/v1/chat/completions',
            { authorization: `Bearer ${GROQ_API_KEY}` },
            {
              ...chatBody(q),
              max_completion_tokens: Math.min(
                MAX_OUTPUT,
                8000 + MIN_OUTPUT - sizeOf(q.system, q.text),
              ),
              ...(q.model.startsWith('openai/gpt-oss') && { reasoning_effort: 'low' }),
            },
            connection,
          ),
        ),
    };
  if (GEMINI_API_KEY)
    available.gemini = {
      id: 'gemini',
      models: env.GEMINI_MODELS,
      dailyRequests: 800,
      dailyTokens: 0,
      maxTokens: 200_000,
      ask: async ({ model, system, text }) => {
        const parsed = geminiAnswer.safeParse(
          await post(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            { 'x-goog-api-key': GEMINI_API_KEY },
            {
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: 'user', parts: [{ text }] }],
              generationConfig: {
                responseMimeType: 'application/json',
                responseJsonSchema: SCHEMA,
                temperature: 0,
                maxOutputTokens: MAX_OUTPUT,
              },
            },
            connection,
          ),
        );
        if (!parsed.success) throw new ProviderError('INVALID', 'unexpected answer');
        const candidate = parsed.data.candidates[0]!;
        if (candidate.finishReason === 'MAX_TOKENS')
          throw new ProviderError('INVALID', 'the answer was cut off');
        const parts = candidate.content?.parts ?? [];
        return {
          value: parse(
            parts
              .filter((p) => !p.thought)
              .map((p) => p.text ?? '')
              .join(''),
          ),
          tokens: parsed.data.usageMetadata?.totalTokenCount ?? 0,
        };
      },
    };
  if (OPENROUTER_API_KEY)
    available.openrouter = {
      id: 'openrouter',
      models: env.OPENROUTER_MODELS,
      dailyRequests: 45,
      dailyTokens: 0,
      maxTokens: 100_000,
      ask: async (q) =>
        chatAnswer(
          await post(
            'https://openrouter.ai/api/v1/chat/completions',
            { authorization: `Bearer ${OPENROUTER_API_KEY}` },
            {
              ...chatBody(q),
              max_tokens: MAX_OUTPUT,
              // OpenRouter itself then refuses every route that costs money.
              provider: { require_parameters: true, max_price: { prompt: 0, completion: 0 } },
            },
            connection,
          ),
        ),
    };
  if (anthropicClient ?? ANTHROPIC_API_KEY) {
    const client =
      anthropicClient ??
      new Anthropic({
        apiKey: ANTHROPIC_API_KEY!,
        // Fixed, so an inherited ANTHROPIC_BASE_URL cannot redirect the key and page text.
        baseURL: 'https://api.anthropic.com',
        timeout: 180_000,
        maxRetries: 1,
      });
    available.anthropic = {
      id: 'anthropic',
      models: [env.AI_MODEL],
      dailyRequests: env.ANTHROPIC_DAILY_REQUESTS,
      dailyTokens: 0,
      maxTokens: 200_000,
      ask: async ({ model, system, text }) => {
        const response = await client.beta.messages
          .parse({
            model,
            max_tokens: 16_000,
            // If a safety classifier declines, the API retries on another model. Haiku has no such option.
            ...(!model.includes('haiku') && {
              betas: ['server-side-fallback-2026-07-01'],
              fallbacks: 'default' as const,
            }),
            system,
            messages: [{ role: 'user', content: text }],
            output_config: { effort: 'medium', format: betaZodOutputFormat(pageFacts) },
          })
          .catch((err: unknown) => {
            throw anthropicError(err);
          });
        if (response.stop_reason !== 'end_turn' || !response.parsed_output)
          throw new ProviderError('INVALID', `no usable output (${response.stop_reason})`);
        const { input_tokens, output_tokens } = response.usage;
        return { value: response.parsed_output, tokens: input_tokens + output_tokens };
      },
    };
  }
  return env.AI_PROVIDER_ORDER.flatMap((id) => available[id] ?? []);
}
