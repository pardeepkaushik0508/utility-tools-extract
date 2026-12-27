import { pino, type DestinationStream, type Logger } from 'pino';
import type { Env } from '../config/env.ts';

export type { Logger };

const SECRETS = [
  'API_KEY',
  'API_KEY_PREVIOUS',
  'ANTHROPIC_API_KEY',
  'GROQ_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'DELIVERY_API_KEY',
  'DELIVERY_SIGNING_SECRET',
  'DATABASE_URL',
] as const;

/** Removes bearer tokens and the configured keys from free text such as error stacks. */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text.replace(/Bearer\s+[^\s"',]+/gi, 'Bearer [REDACTED]');
  for (const s of secrets) out = out.replaceAll(s, '[REDACTED]');
  return out;
}

export function createLogger(
  env: Pick<Env, 'LOG_LEVEL' | (typeof SECRETS)[number]>,
  destination?: DestinationStream,
): Logger {
  const secrets = SECRETS.map((name) => env[name]).filter((s): s is string => !!s);
  const password = URL.canParse(env.DATABASE_URL) && new URL(env.DATABASE_URL).password;
  if (password) secrets.push(password, decodeURIComponent(password));
  return pino(
    {
      level: env.LOG_LEVEL,
      timestamp: pino.stdTimeFunctions.isoTime,
      base: undefined,
      redact: {
        paths: [
          'authorization',
          'cookie',
          'headers',
          'env',
          '*.authorization',
          '*.cookie',
          ...SECRETS,
          ...SECRETS.map((name) => `*.${name}`),
        ],
        censor: '[REDACTED]',
      },
      serializers: {
        err: (e: unknown) => {
          const { name, message, stack } = e instanceof Error ? e : new Error(String(e));
          return {
            name,
            message: redactText(message, secrets),
            stack: redactText(stack ?? '', secrets),
          };
        },
      },
    },
    destination ?? pino.destination(1),
  );
}
