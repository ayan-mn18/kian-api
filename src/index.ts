import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { ensureBuckets } from './services/storage.service.js';

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info(`Kian API listening on http://localhost:${env.PORT} [${env.NODE_ENV}]`);
});

// Surface a misconfigured Storage setup at boot rather than on the first
// upload. Non-fatal: the rest of the API works fine without it, and the
// buckets are re-checked lazily on the next write anyway.
void ensureBuckets().catch((err) =>
  logger.warn({ err }, 'storage buckets unavailable — uploads and renders will fail'),
);

/** Finish in-flight requests before exiting so deploys don't drop connections. */
function shutdown(signal: string) {
  logger.info(`${signal} received, shutting down`);
  server.close(() => {
    logger.info('server closed');
    process.exit(0);
  });
  setTimeout(() => {
    logger.error('forced shutdown after 10s timeout');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'unhandled promise rejection');
});
