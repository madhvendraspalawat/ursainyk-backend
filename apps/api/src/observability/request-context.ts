import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request } from 'express';

export interface RequestContext {
  requestId: string;
  /** Held, not copied: the authenticated user is attached after this is created. */
  req: Request;
}

/** Per-request state, reachable from anywhere in the request's async chain. */
export const requestContext = new AsyncLocalStorage<RequestContext>();

/** The current request's id and (once authenticated) user, for a log line. */
export function currentRequestFields(): {
  requestId?: string;
  userId?: string;
} {
  const store = requestContext.getStore();
  if (!store) return {};
  const userId = (store.req as { user?: { userId?: unknown } }).user?.userId;
  return {
    requestId: store.requestId,
    ...(typeof userId === 'string' && { userId }),
  };
}
