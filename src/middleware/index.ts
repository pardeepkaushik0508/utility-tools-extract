import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Env } from '../config/env.ts';
import { createCredentialCheck } from '../security/authentication.ts';
import { AppError } from '../utils/errors.ts';
import type { Logger } from '../utils/logger.ts';

export interface Locals {
  requestId: string;
  startedAt: number;
}

/** Correlation id plus one access log line per request. Query strings and headers are not logged. */
export const requestContext =
  (log: Logger): RequestHandler =>
  (req, res, next) => {
    const supplied = req.get('x-request-id');
    const locals: Locals = {
      requestId: supplied && /^[\w-]{8,64}$/.test(supplied) ? supplied : randomUUID(),
      startedAt: Date.now(),
    };
    Object.assign(res.locals, locals);
    res.set('X-Request-Id', locals.requestId);
    const { method, path } = req;
    res.on('close', () => {
      log.info(
        {
          operation: 'request',
          requestId: locals.requestId,
          method,
          path: path.slice(0, 200),
          status: res.statusCode,
          completed: res.writableFinished,
          durationMs: Date.now() - locals.startedAt,
          ...(res.locals.logFields as object | undefined),
        },
        'request',
      );
    });
    next();
  };

const limited = () => new AppError('RATE_LIMITED', 429, 'Too many requests.');

/** Valid credentials are checked first, so failed attempts from a shared proxy cannot lock them out. */
export function authenticate(env: Env): RequestHandler {
  const isValid = createCredentialCheck([env.API_KEY, env.API_KEY_PREVIOUS]);
  const throttleFailures = rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: env.AUTH_FAILURE_MAX,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(limited()),
  });
  return (req, res, next) => {
    if (isValid(req.get('authorization'))) return next();
    void throttleFailures(req, res, (err?: unknown) => {
      if (err) return next(err);
      res.set('WWW-Authenticate', 'Bearer');
      next(new AppError('UNAUTHENTICATED', 401, 'A valid API credential is required.'));
    });
  };
}

/** Runs after authentication. The only caller is one trusted server, so all callers share one limit. */
export const limitRequests = (env: Env): RequestHandler =>
  rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: env.RATE_LIMIT_MAX_REQUESTS,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: () => 'authenticated',
    handler: (_req, _res, next) => next(limited()),
  });

function fromFramework(err: unknown): AppError | null {
  const { type, status } = err as { type?: string; status?: number };
  if (type === 'entity.parse.failed')
    return new AppError('INVALID_JSON', 400, 'The body is not valid JSON.');
  if (type === 'entity.too.large')
    return new AppError('PAYLOAD_TOO_LARGE', 413, 'The body is too large.');
  if (status && status >= 400 && status < 500)
    return new AppError('BAD_REQUEST', status, 'The request could not be read.');
  return null;
}

export const errorHandler =
  (log: Logger): ErrorRequestHandler =>
  (err: unknown, _req, res, next) => {
    const { requestId } = res.locals as Locals;
    let known = err instanceof AppError ? err : fromFramework(err);
    if (!known) {
      log.error({ err, requestId }, 'unhandled error');
      known = new AppError('INTERNAL_ERROR', 500, 'An internal error occurred.');
    }
    if (res.headersSent) return next(err);
    if (known.retryAfterSeconds) res.set('Retry-After', String(known.retryAfterSeconds));
    res.locals.logFields = { errorCode: known.code };
    res.status(known.status).json({
      success: false,
      requestId,
      error: { code: known.code, message: known.message },
    });
  };
