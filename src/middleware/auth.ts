import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { ApiError } from '../lib/errors.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: { id: string; email: string };
      requestId?: string;
    }
  }
}

/** Verifies the `Authorization: Bearer <jwt>` header and attaches req.user. */
export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;

  if (!header?.startsWith('Bearer ')) {
    return next(ApiError.unauthorized('Missing Bearer token'));
  }

  try {
    const payload = jwt.verify(header.slice(7), env.JWT_SECRET, {
      issuer: 'kian-api',
    }) as jwt.JwtPayload;

    if (!payload.sub) return next(ApiError.unauthorized('Malformed token'));

    req.user = { id: payload.sub, email: String(payload.email ?? '') };
    return next();
  } catch (err) {
    const message =
      err instanceof jwt.TokenExpiredError ? 'Access token has expired' : 'Invalid access token';
    return next(ApiError.unauthorized(message));
  }
}

/** Convenience accessor for routes mounted behind requireAuth. */
export function currentUser(req: Request): { id: string; email: string } {
  if (!req.user) throw ApiError.unauthorized();
  return req.user;
}
