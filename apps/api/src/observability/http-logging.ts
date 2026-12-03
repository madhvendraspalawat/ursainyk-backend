import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { requestContext } from './request-context';

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * First middleware of every request:
 *
 *  - Request id. A well-formed X-Request-Id from the caller (or the load
 *    balancer) is kept, anything else is replaced, and the id is echoed on
 *    the response. A caller cannot inject arbitrary text into the logs.
 *  - Async context, so any log line written while serving the request can
 *    carry the id.
 *  - One access-log line when the response is finished: method, route
 *    PATTERN, status, duration. Never the URL, the query string or a body:
 *    ids, phone numbers and tokens travel in those.
 */
export function httpLogging() {
  const logger = new Logger('http');
  return (req: Request, res: Response, next: NextFunction): void => {
    const supplied = req.headers['x-request-id'];
    const requestId =
      typeof supplied === 'string' && REQUEST_ID.test(supplied)
        ? supplied
        : randomUUID();
    res.setHeader('X-Request-Id', requestId);

    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const route = routePattern(req);
      // The load balancer polls this every few seconds.
      if (route === '/health' && res.statusCode === 200) return;
      const userId = (req as { user?: { userId?: unknown } }).user?.userId;
      const line = {
        message: 'request',
        requestId,
        ...(typeof userId === 'string' && { userId }),
        method: req.method,
        route,
        status: res.statusCode,
        durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
      };
      if (res.statusCode >= 500) logger.warn(line);
      else logger.log(line);
    });

    requestContext.run({ requestId, req }, next);
  };
}

/** The matched route as declared (`/identity/users/:id`), never the URL requested. */
export function routePattern(req: Request): string {
  const route = (req as { route?: { path?: unknown } }).route;
  return typeof route?.path === 'string'
    ? `${req.baseUrl ?? ''}${route.path}`
    : '(unmatched)';
}
