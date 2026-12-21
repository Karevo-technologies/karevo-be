import { AsyncLocalStorage } from 'async_hooks';
import { NextFunction, Request, Response } from 'express';

/** Where a request came from, available to the security log without passing it around. */
export interface RequestContext {
  ip: string | null;
  /** The raw X-Forwarded-For chain. The client can write its first entries, so it is a lead, not proof. */
  forwardedFor: string | null;
  userAgent: string | null;
  method: string;
  /** Without the query string, which could carry a token. */
  path: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function requestContext(): RequestContext | undefined {
  return storage.getStore();
}

export function requestContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  const forwarded = req.get('x-forwarded-for');
  storage.run(
    {
      ip: req.ip ?? null,
      forwardedFor: forwarded ? forwarded.slice(0, 300) : null,
      userAgent: req.get('user-agent')?.slice(0, 512) ?? null,
      method: req.method,
      path: (req.originalUrl ?? req.url).split('?')[0].slice(0, 200),
    },
    next,
  );
}
