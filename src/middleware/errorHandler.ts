import type { NextFunction, Request, Response } from 'express';
import { MulterError } from 'multer';
import { ZodError } from 'zod';
import { ApiError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { recordEvent } from '../services/log.service.js';

export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json({
    error: { code: 'not_found', message: `No route for ${req.method} ${req.path}` },
  });
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  const requestId = req.requestId;

  if (err instanceof ZodError) {
    return res.status(400).json({
      error: {
        code: 'validation_error',
        message: 'Request validation failed',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      requestId,
    });
  }

  // An upload that's too large is the user's mistake, not ours — say so plainly
  // instead of letting it fall through to a 500.
  if (err instanceof MulterError) {
    return res.status(400).json({
      error: {
        code: 'upload_rejected',
        message:
          err.code === 'LIMIT_FILE_SIZE'
            ? 'That image is larger than 20 MB'
            : 'That upload could not be read',
      },
      requestId,
    });
  }

  if (err instanceof ApiError) {
    return res.status(err.status).json({
      error: { code: err.code, message: err.message, details: err.details },
      requestId,
    });
  }

  // Anything unrecognised is a bug: log the stack, tell the client nothing.
  logger.error({ err, requestId }, 'unhandled error');
  void recordEvent({
    userId: req.user?.id,
    level: 'error',
    event: 'api.unhandled_error',
    message: err instanceof Error ? err.message : 'Unknown error',
    context: { path: req.path, method: req.method },
    requestId,
  });

  return res.status(500).json({
    error: { code: 'internal_error', message: 'Something went wrong on our end' },
    requestId,
  });
}
