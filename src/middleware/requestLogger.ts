import crypto from 'node:crypto';
import pinoHttp from 'pino-http';
import { logger } from '../lib/logger.js';

/**
 * Structured HTTP logging. Assigns every request an id, echoes it back on
 * `x-request-id`, and exposes it as `req.requestId` so handlers can correlate
 * durable event-log rows with the console log stream.
 */
export const requestLogger = pinoHttp({
  logger,
  genReqId(req, res) {
    const existing = req.headers['x-request-id'];
    const id = (Array.isArray(existing) ? existing[0] : existing) ?? crypto.randomUUID();
    res.setHeader('x-request-id', id);
    (req as { requestId?: string }).requestId = id;
    return id;
  },
  customLogLevel(_req, res, err) {
    if (err || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  customSuccessMessage(req, res) {
    return `${req.method} ${req.url} → ${res.statusCode}`;
  },
  autoLogging: {
    ignore: (req) => req.url === '/health' || req.url === '/health/live',
  },
});
