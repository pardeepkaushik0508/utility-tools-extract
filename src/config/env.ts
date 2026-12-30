import { isIP } from 'node:net';
import { z } from 'zod';
import { SOURCES } from './sources.ts';

const int = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);
const bool = (def: boolean) =>
  z
    .enum(['true', 'false'])
    .default(def ? 'true' : 'false')
    .transform((v) => v === 'true');

/** Protections that can be stated in the configuration but not switched off. */
const alwaysOn = z.literal('true', 'cannot be switched off').default('true');

// 32 random bytes in base64url are 43 characters; the distinct-character check rejects placeholders.
const apiKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43,128}$/, 'must be 43-128 base64url characters (npm run generate-secret)')
  .refine((v) => new Set(v).size >= 16, 'is not random enough (npm run generate-secret)');

const DELIVERY_URL_RULE =
  'must be a plain https:// address with a host name: no port, user, query or IP address';
function isDeliveryUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const u = new URL(value);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return (
    u.protocol === 'https:' &&
    !(u.port || u.username || u.password || u.search || u.hash) &&
    !isIP(host) &&
    host.includes('.')
  );
}

export const AI_PROVIDER_IDS = ['groq', 'gemini', 'openrouter', 'anthropic'] as const;
const list = (v: string) => [
  ...new Set(
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];
const idList = <T extends string>(known: readonly T[], fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform(list)
    .pipe(z.array(z.enum(known)));
const providerKey = z.string().min(20).max(300).optional();
const models = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform(list)
    .pipe(
      z
        .array(z.string().regex(/^[\w./:-]{1,100}$/))
        .min(1)
        .max(5),
    );

const confirmableIds = SOURCES.filter((s) => s.permission === 'REQUIRES_PERMISSION').map(
  (s) => s.id,
);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: int(10000, 0, 65535),
    HOST: z.string().default('0.0.0.0'),
    API_KEY: apiKey,
    API_KEY_PREVIOUS: apiKey.optional(),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
    TRUST_PROXY_HOPS: int(0, 0, 5),
    HTTP_USER_AGENT: z
      .string()
      .regex(/^[\x20-\x7e]{3,200}$/)
      .default('data-extract-service/1.0'),
    CACHE_ENABLED: bool(true),
    CACHE_TTL_SECONDS: int(21600, 1, 86400),
    // Seven days of details at 40 requests a day, and the listings, for two sources.
    CACHE_MAX_ENTRIES: int(600, 1, 2000),
    MEMORY_SOFT_LIMIT_MB: int(380, 100, 16384),
    REQUEST_TIMEOUT_MS: int(15000, 100, 60000),
    OPERATION_TIMEOUT_MS: int(25000, 100, 90000),
    MAX_HTML_BYTES: int(2097152, 1024, 10485760),
    // Upper bounds, not suggestions: the service refuses to start with looser values.
    /** For each source, as are the reserved ones. */
    MAX_REQUESTS_PER_24_HOURS: int(40, 1, 40),
    MAX_CONCURRENT_REQUESTS: int(1, 1, 1),
    RESERVED_REQUESTS: int(2, 0, 39),
    /** Whether notices of past years are worth requests. They are listed either way. */
    HISTORICAL_DISCOVERY: bool(false),
    PERSISTENT_BUDGET: alwaysOn,
    INCREMENTAL_SYNC: alwaysOn,
    DUPLICATE_PREVENTION: alwaysOn,
    DATABASE_URL: z
      .string()
      .regex(
        /^(?:postgres(?:ql)?:\/\/\S+|sqlite:(?:\/|[A-Za-z]:[\\/]).+)$/,
        'must be a postgresql:// address, or sqlite: and the full path of a file on a persistent disk',
      )
      .max(1000),
    PDF_EXTRACTION: bool(true),
    MAX_PDF_BYTES: int(10485760, 1024, 26214400),
    MAX_PDF_PAGES: int(60, 1, 300),
    PDF_TIMEOUT_MS: int(20000, 100, 60000),
    PDF_MEMORY_MB: int(160, 32, 1024),
    /** Pages without usable text, such as scans, that are recognised from their picture; 0 turns it off. */
    OCR_MAX_PAGES: int(10, 0, 60),
    OCR_TIMEOUT_MS: int(240000, 1000, 480000),
    // Where finished records are sent. All three are needed; without them records wait in the queue.
    DELIVERY_URL: z.string().max(500).refine(isDeliveryUrl, DELIVERY_URL_RULE).optional(),
    DELIVERY_API_KEY: apiKey.optional(),
    DELIVERY_SIGNING_SECRET: apiKey.optional(),
    DELIVERY_MAX_ATTEMPTS: int(10, 1, 50),
    AI_EXTRACTION: bool(true),
    // Every provider is optional. Those with a key are asked in this order.
    AI_PROVIDER_ORDER: idList(AI_PROVIDER_IDS, 'groq,gemini,openrouter,anthropic').refine(
      (ids) => ids.length > 0,
      'must name a provider',
    ),
    GROQ_API_KEY: providerKey,
    GROQ_MODELS: models('openai/gpt-oss-120b,openai/gpt-oss-20b'),
    GEMINI_API_KEY: providerKey,
    GEMINI_MODELS: models('gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.8-flash'),
    OPENROUTER_API_KEY: providerKey,
    OPENROUTER_MODELS: models(
      'z-ai/glm-5.3:free,nvidia/nemotron-3.5-super-vl:free,google/gemma-4-31b-it:free',
    ),
    ANTHROPIC_API_KEY: providerKey,
    ANTHROPIC_DAILY_REQUESTS: int(50, 1, 10000),
    AI_MODEL: z
      .string()
      .regex(/^claude-[a-z0-9-]{1,60}$/)
      .default('claude-haiku-5-5'),
    MAX_RECORDS_PER_REQUEST: int(100, 1, 100),
    MAX_REDIRECTS: int(3, 0, 5),
    MAX_RETRIES: int(1, 0, 3),
    RATE_LIMIT_WINDOW_MS: int(60000, 1000, 3600000),
    RATE_LIMIT_MAX_REQUESTS: int(30, 1, 10000),
    AUTH_FAILURE_MAX: int(10, 1, 1000),
    ENABLE_OFFICIAL_SOURCES: bool(false),
    ENABLE_SECONDARY_SOURCES: bool(false),
    // Looks at every listing of the enabled sources by itself, in case a signal never comes.
    AUTO_REFRESH: bool(true),
    REFRESH_INTERVAL_HOURS: int(6, 1, 168),
    // Hours in India during which queued work may contact sources, such as 4-23; 0-24 is always.
    OPERATING_HOURS: z
      .string()
      .regex(/^\d{1,2}-\d{1,2}$/, 'must look like 4-23')
      .default('4-23')
      .transform((v) => v.split('-').map(Number) as [number, number])
      .refine(([from, to]) => from < to && to <= 24, 'must be two hours in order, up to 24'),
    // Spreads requests for old gaps over the operating hours, so that news finds budget all day.
    BACKLOG_PACING: bool(true),
    // Switches single sources off, whatever their permission.
    DISABLED_SOURCES: idList(
      SOURCES.map((s) => s.id),
      '',
    ),
    PERMISSION_CONFIRMED_SOURCES: z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .refine(
        (ids) => ids.every((id) => confirmableIds.includes(id)),
        `accepts only: ${confirmableIds.join(', ')}`,
      ),
  })
  .refine((e) => e.API_KEY !== e.API_KEY_PREVIOUS, {
    path: ['API_KEY_PREVIOUS'],
    message: 'must differ from API_KEY',
  })
  .refine((e) => e.RESERVED_REQUESTS < e.MAX_REQUESTS_PER_24_HOURS, {
    path: ['RESERVED_REQUESTS'],
    message: 'must be below MAX_REQUESTS_PER_24_HOURS',
  })
  .refine(
    (e) => new Set([!e.DELIVERY_URL, !e.DELIVERY_API_KEY, !e.DELIVERY_SIGNING_SECRET]).size === 1,
    {
      path: ['DELIVERY_URL'],
      message: 'DELIVERY_URL, DELIVERY_API_KEY and DELIVERY_SIGNING_SECRET belong together',
    },
  )
  .refine(
    (e) =>
      !e.DELIVERY_API_KEY ||
      ![e.DELIVERY_SIGNING_SECRET, e.API_KEY, e.API_KEY_PREVIOUS].includes(e.DELIVERY_API_KEY),
    { path: ['DELIVERY_API_KEY'], message: 'must differ from every other secret' },
  );

export type Env = z.infer<typeof schema>;

/** Throws an error that names the invalid variables but never their values. */
export function loadEnv(raw: NodeJS.ProcessEnv): Env {
  const present = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== ''));
  const result = schema.safeParse(present);
  if (result.success) return result.data;
  const lines = result.error.issues.map((i) => {
    const name = i.path.join('.');
    return `  ${name}: ${name in present || i.code === 'custom' ? i.message : 'is required'}`;
  });
  throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
}
