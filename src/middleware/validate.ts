import type { NextFunction, Request, Response } from 'express';
import type { ZodTypeAny, z } from 'zod';

/**
 * Parses and REPLACES req.body with the schema result, so handlers downstream
 * get the coerced, stripped value rather than raw input.
 */
export function validateBody<T extends ZodTypeAny>(schema: T) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) return next(result.error);
    req.body = result.data as z.infer<T>;
    next();
  };
}

/**
 * Validates req.query. Express 5 makes req.query a getter-only property, so the
 * parsed result is attached as `res.locals.query` instead of reassigned.
 */
export function validateQuery<T extends ZodTypeAny>(schema: T) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.query);
    if (!result.success) return next(result.error);
    res.locals.query = result.data as z.infer<T>;
    next();
  };
}
