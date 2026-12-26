import { pino, type DestinationStream, type Logger } from 'pino';
import type { Env } from '../config/env.ts';

export type { Logger };

/** Removes bearer tokens and the configured keys from free text such as error stacks. */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text.replace(/Bearer\s+[^\s"',]+/gi, 'Bearer [REDACTED]');
  for (const s of secrets) out = out.replaceAll(s, '[REDACTED]');
  return out;
}

export function createLogger(
  env: Pick<Env, 'LOG_LEVEL' | 'API_KEY' | 'API_KEY_PREVIOUS' | 'ANTHROPIC_API_KEY'>,
  destination?: DestinationStream,
): Logger {
  const secrets = [env.API_KEY, env.API_KEY_PREVIOUS, env.ANTHROPIC_API_KEY].filter(
    (s): s is string => !!s,
  );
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
          'API_KEY',
          '*.authorization',
          '*.cookie',
          '*.API_KEY',
          'ANTHROPIC_API_KEY',
          '*.ANTHROPIC_API_KEY',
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
