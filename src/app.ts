import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Env } from './config/env.ts';
import { authenticate, errorHandler, limitRequests, requestContext } from './middleware/index.ts';
import { apiRouter } from './routes/api.ts';
import type { ExtractionService } from './services/extraction.service.ts';
import { AppError } from './utils/errors.ts';
import type { Logger } from './utils/logger.ts';

export function createApp(env: Env, service: ExtractionService, log: Logger): Express {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.set('query parser', 'simple');

  app.use(requestContext(log));
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      },
    }),
  );
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  // Health says the process runs; ready says it can also reach its database.
  app.get('/ready', async (_req, res) => {
    await service.ready();
    res.json({ status: 'ready' });
  });
  app.use('/api/v1', authenticate(env), limitRequests(env), apiRouter(env, service));
  app.use(() => {
    throw new AppError('NOT_FOUND', 404, 'No such endpoint.');
  });
  app.use(errorHandler(log));
  return app;
}
