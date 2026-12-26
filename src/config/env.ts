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
    CACHE_MAX_ENTRIES: int(200, 1, 2000),
    MEMORY_SOFT_LIMIT_MB: int(380, 100, 16384),
    REQUEST_TIMEOUT_MS: int(15000, 100, 60000),
    OPERATION_TIMEOUT_MS: int(25000, 100, 90000),
    MAX_HTML_BYTES: int(2097152, 1024, 10485760),
    // Upper bounds, not suggestions: the service refuses to start with looser values.
    MAX_REQUESTS_PER_24_HOURS: int(40, 1, 40),
    MAX_CONCURRENT_REQUESTS: int(1, 1, 1),
    RESERVED_REQUESTS: int(2, 0, 39),
    PERSISTENT_BUDGET: alwaysOn,
    INCREMENTAL_SYNC: alwaysOn,
    DUPLICATE_PREVENTION: alwaysOn,
    STATE_FILE: z.string().max(500).optional(),
    AI_EXTRACTION: bool(true),
    AI_MODEL: z
      .string()
      .regex(/^claude-[a-z0-9-]{1,60}$/)
      .default('claude-opus-5-6'),
    ANTHROPIC_API_KEY: z.string().min(20).max(300).optional(),
    MAX_RECORDS_PER_REQUEST: int(100, 1, 100),
    MAX_REDIRECTS: int(3, 0, 5),
    MAX_RETRIES: int(1, 0, 3),
    RATE_LIMIT_WINDOW_MS: int(60000, 1000, 3600000),
    RATE_LIMIT_MAX_REQUESTS: int(30, 1, 10000),
    AUTH_FAILURE_MAX: int(10, 1, 1000),
    ENABLE_OFFICIAL_SOURCES: bool(false),
    ENABLE_SECONDARY_SOURCES: bool(false),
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
  // Silently using a temporary folder in production would forget the budget on every deploy.
  .refine((e) => e.STATE_FILE || e.NODE_ENV !== 'production', {
    path: ['STATE_FILE'],
    message: 'is required in production and must be on a persistent disk',
  })
  .refine((e) => e.STATE_FILE !== ':memory:' || e.NODE_ENV === 'test', {
    path: ['STATE_FILE'],
    message: 'must be a file: the request budget has to survive a restart',
  })
  .transform((e) => ({ ...e, STATE_FILE: e.STATE_FILE ?? 'data/state.db' }));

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
