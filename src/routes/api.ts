import express, { Router, type Response } from 'express';
import type { z } from 'zod';
import { API_VERSION, CATEGORIES, SERVICE_NAME } from '../config/constants.ts';
import type { Env } from '../config/env.ts';
import { isEnabled, SOURCES } from '../config/sources.ts';
import type { Locals } from '../middleware/index.ts';
import type { ExtractionService } from '../services/extraction.service.ts';
import { AppError } from '../utils/errors.ts';
import {
  noInput,
  recordParams,
  requestSchemas,
  sourceParams,
} from '../validators/request.schema.ts';

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  // Zod messages describe the expected shape and field names, not the submitted values.
  const detail = result.error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || 'request'}: ${i.message}`)
    .join('; ');
  throw new AppError('INVALID_REQUEST', 400, detail.slice(0, 500));
}

function send(res: Response, data: unknown, meta: Record<string, unknown> = {}): void {
  const { requestId, startedAt } = res.locals as Locals;
  const count = Array.isArray(data) ? data.length : 1;
  res.locals.logFields = { records: count, cached: meta.cached, stale: meta.stale };
  res.json({
    success: true,
    requestId,
    data,
    meta: { count, ...meta, durationMs: Date.now() - startedAt },
  });
}

export function apiRouter(env: Env, service: ExtractionService): Router {
  const router = Router({ caseSensitive: true });
  const schemas = requestSchemas(env.MAX_RECORDS_PER_REQUEST);
  const json = express.json({ limit: '128kb', strict: true, inflate: false });
  const notAllowed =
    (allow: string): express.RequestHandler =>
    (_req, res) => {
      res.set('Allow', allow);
      throw new AppError('METHOD_NOT_ALLOWED', 405, `Use ${allow}.`);
    };
  const get = (path: string, handler: express.RequestHandler) =>
    router.route(path).get(handler).all(notAllowed('GET'));
  const post = (path: string, handler: express.RequestHandler) =>
    router.route(path).post(json, handler).all(notAllowed('POST'));

  get('/status', (req, res) => {
    parse(noInput, req.query);
    const enabled = SOURCES.filter((s) => isEnabled(s, env));
    send(res, {
      service: SERVICE_NAME,
      apiVersion: API_VERSION,
      startedAt: service.statistics().startedAt,
      cacheEnabled: env.CACHE_ENABLED,
      cacheTtlSeconds: env.CACHE_TTL_SECONDS,
      sources: { registered: SOURCES.length, enabled: enabled.map((s) => s.id) },
    });
  });

  get('/sources', (req, res) => {
    parse(noInput, req.query);
    send(
      res,
      SOURCES.map((s) => service.describeSource(s)),
    );
  });

  get('/sources/:sourceId/status', (req, res) => {
    parse(noInput, req.query);
    const { sourceId } = parse(sourceParams, req.params);
    const { id, enabled, permission, health } = service.describeSource(service.getSource(sourceId));
    send(res, { id, enabled, permission, health });
  });

  post('/sources/:sourceId/test', async (req, res) => {
    parse(noInput, req.query);
    parse(noInput, req.body ?? {});
    const { sourceId } = parse(sourceParams, req.params);
    send(res, await service.testSource(sourceId), { cached: false, stale: false });
  });

  get('/categories', (req, res) => {
    parse(noInput, req.query);
    send(
      res,
      CATEGORIES.map((id) => {
        const offering = SOURCES.filter((s) => s.listings[id]);
        return {
          id,
          sources: offering.map((s) => s.id),
          enabledSources: offering.filter((s) => isEnabled(s, env)).map((s) => s.id),
        };
      }),
    );
  });

  get('/notifications', (req, res) => {
    const { records, nextCursor } = service.list(parse(schemas.list, req.query));
    send(res, records, { cached: true, stale: records.some(service.isExpired), nextCursor });
  });

  get('/notifications/:id', (req, res) => {
    parse(noInput, req.query);
    const record = service.find(parse(recordParams, req.params).id);
    send(res, record, { cached: true, stale: service.isExpired(record) });
  });

  post('/extract', async (req, res) => {
    parse(noInput, req.query);
    const { records, ...meta } = await service.extract(parse(schemas.extract, req.body));
    send(res, records, meta);
  });

  post('/sync', async (req, res) => {
    parse(noInput, req.query);
    const { data, summary, targets } = await service.sync(parse(schemas.sync, req.body));
    send(res, data, {
      cached: targets.every((t) => t.cached || !t.ok),
      stale: targets.some((t) => t.stale),
      partial: targets.some((t) => t.partial || !t.ok),
      summary,
      targets,
    });
  });

  post('/signals', (req, res) => {
    parse(noInput, req.query);
    send(res, service.signal(parse(schemas.signal, req.body)));
  });

  get('/statistics', (req, res) => {
    parse(noInput, req.query);
    send(res, service.statistics());
  });

  return router;
}
