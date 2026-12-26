import type { NextFunction, Request, Response } from 'express';
import type { Database } from './db.js';
import { TwiggyError } from './errors.js';
import { authenticate } from './services/auth.js';
import type { User } from './services/users.js';

declare module 'express-serve-static-core' { interface Request { user?: User; token?: string } }

export const bearer = (req: Request) => {
  const h = req.headers.authorization ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m?.[1];
};

export const requireUser = (ctx: Database) => (req: Request, _res: Response, next: NextFunction) => {
  req.token = bearer(req);
  req.user = authenticate(ctx, req.token);
  next();
};

/** Tiny fixed-window per-IP limiter for unauthenticated endpoints. */
export const rateLimit = (max: number, windowMs = 60_000) => {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = req.ip ?? 'unknown', t = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < t) hits.set(key, { n: 1, reset: t + windowMs });
    else if (++h.n > max) return next(new TwiggyError('RATE_LIMITED', 'Too many requests. Slow down.'));
    next();
  };
};

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof TwiggyError) return void res.status(err.httpStatus).json({ error: err.toJSON() });
  if ((err as any)?.type === 'entity.parse.failed') return void res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Invalid JSON body.' } });
  console.error('[http] unexpected error', err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong on our side.' } });
}
