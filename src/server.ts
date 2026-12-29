import { createApp } from './app.ts';
import { loadEnv, type Env } from './config/env.ts';
import { isEnabled, SOURCES } from './config/sources.ts';
import { AiService } from './services/ai.service.ts';
import { createPool, migrate } from './services/database.ts';
import { DeliveryService } from './services/delivery.service.ts';
import { ExtractionService } from './services/extraction.service.ts';
import { HttpService } from './services/http.service.ts';
import { Scheduler } from './services/scheduler.service.ts';
import { assertPersistent } from './services/sqlite.ts';
import { DAY_MS, Store } from './services/store.service.ts';
import { createLogger } from './utils/logger.ts';

let env: Env;
try {
  env = loadEnv(process.env);
} catch (err) {
  process.stderr.write(`${(err as Error).message}\n`);
  process.exit(1);
}

const log = createLogger(env);
const shutdown = new AbortController();
assertPersistent(env.DATABASE_URL);
const pool = createPool(env.DATABASE_URL, log);
const store = new Store(env, log, pool);
// Without the database there is no budget, so the service does not start; the platform tries again.
try {
  const applied = await migrate(pool);
  if (applied.length) log.info({ operation: 'migrate', applied }, 'database migrated');
  await store.saveSources(
    SOURCES.map((s) => ({
      id: s.id,
      config: { ...s, allowedPaths: s.allowedPaths.map(String) },
      enabled: isEnabled(s, env),
    })),
  );
  await store.prune();
  await store.indexRecords();
} catch (err) {
  log.error({ err }, 'could not prepare the database');
  process.exit(1);
}
const http = new HttpService(env, shutdown.signal, store);
const service = new ExtractionService(
  env,
  http,
  store,
  new AiService(env, store, log, shutdown.signal),
  log,
);
const scheduler = new Scheduler(service.sourceWork, log);
// Apart, so that a slow AI answer never holds up the discovery of news.
const aiScheduler = new Scheduler(service.aiWork, log);
const delivery = new DeliveryService(env, store, log, shutdown.signal);
const deliveries = new Scheduler(delivery, log);
service.onSaved = () => delivery.onWork?.();
service.askReceiver = (pages) => delivery.known(pages);
const pruning = setInterval(() => {
  store.prune().catch((err: unknown) => log.error({ err }, 'pruning failed'));
}, DAY_MS);
pruning.unref();
const app = createApp(env, service, log);

const server = app.listen(env.PORT, env.HOST, (err) => {
  if (err) {
    log.error({ err }, 'could not start');
    process.exit(1);
  }
  log.info({ operation: 'start', port: env.PORT, nodeEnv: env.NODE_ENV }, 'listening');
  deliveries.start();
  service
    .rereadSaved()
    .catch((err: unknown) => log.error({ err }, 'saved pages were not read again'))
    .finally(() => {
      if (shutdown.signal.aborted) return;
      scheduler.start();
      aiScheduler.start();
    });
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.maxConnections = 100;

function stop(reason: string): void {
  if (shutdown.signal.aborted) return;
  log.info({ operation: 'stop', reason }, 'shutting down');
  shutdown.abort();
  clearInterval(pruning);
  const stopped = [scheduler.stop(), aiScheduler.stop(), deliveries.stop()];
  server.close(
    () =>
      void Promise.allSettled([...stopped, http.close(), delivery.close()])
        .then(() => store.close())
        .finally(() => process.exit(process.exitCode ?? 0)),
  );
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
const crash = (err: unknown) => {
  log.error({ err }, 'fatal error');
  process.exitCode = 1;
  stop('fatal error');
};
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);
