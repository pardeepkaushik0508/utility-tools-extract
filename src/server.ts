import { createApp } from './app.ts';
import { loadEnv, type Env } from './config/env.ts';
import { AiService } from './services/ai.service.ts';
import { ExtractionService } from './services/extraction.service.ts';
import { HttpService } from './services/http.service.ts';
import { Scheduler } from './services/scheduler.service.ts';
import { Store } from './services/store.service.ts';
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
// Throws, and so stops the start, if the file cannot be opened: without it there is no budget.
const store = new Store(env);
const http = new HttpService(env, shutdown.signal, store);
const service = new ExtractionService(env, http, store, new AiService(env, store, log), log);
const scheduler = new Scheduler(service, log);
const app = createApp(env, service, log);

const server = app.listen(env.PORT, env.HOST, (err) => {
  if (err) {
    log.error({ err }, 'could not start');
    process.exit(1);
  }
  log.info({ operation: 'start', port: env.PORT, nodeEnv: env.NODE_ENV }, 'listening');
  scheduler.start();
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.maxConnections = 100;

function stop(reason: string): void {
  if (shutdown.signal.aborted) return;
  log.info({ operation: 'stop', reason }, 'shutting down');
  shutdown.abort();
  const stopped = scheduler.stop();
  server.close(
    () =>
      void Promise.allSettled([stopped, http.close()]).then(() => {
        store.close();
        process.exit(process.exitCode ?? 0);
      }),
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
