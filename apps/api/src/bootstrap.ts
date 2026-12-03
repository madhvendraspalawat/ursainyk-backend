import type { INestApplication } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import type { NextFunction, Request, Response } from 'express';
import { APP_ENV, type ApiEnv } from './env/env.module';
import { AllExceptionsFilter } from './observability/all-exceptions.filter';
import { httpLogging } from './observability/http-logging';

/**
 * Everything about the HTTP edge that is not a route: called by main.ts and
 * by the e2e helper alike, so what runs in production is what is tested.
 */
export function configureApp(app: INestApplication): void {
  const env = app.get<ApiEnv>(APP_ENV);
  const express = app as NestExpressApplication;

  // Behind a load balancer every request arrives from the balancer's
  // address. Trust exactly the configured number of proxies and take the
  // client address they appended. Never `true`: that would let any client
  // choose its own address with an X-Forwarded-For header, and with it
  // dodge every per-address rate limit.
  express.set('trust proxy', env.trustProxyHops);

  // First, so every later middleware and every handler runs inside the
  // request's context: request id, access log (ADR-0019).
  app.use(httpLogging());

  // Security headers for a JSON API: nothing here is ever rendered, framed
  // or allowed to load anything.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      // Only meaningful over TLS, which production terminates at the balancer.
      hsts: env.strict
        ? { maxAge: 15_552_000, includeSubDomains: true }
        : false,
    }),
  );
  // Responses carry personal data: no cache, shared or private, keeps a copy.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Browsers on the listed origins may call the API. Exact matches only.
  // No credentials: auth is a bearer header, not a cookie. Requests with no
  // Origin (the mobile app, server-to-server) are unaffected by CORS.
  app.enableCors({
    origin: env.corsAllowedOrigins,
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    maxAge: 600,
  });

  // The only exception filter: validation, duplicates, missing rows and
  // the generic 500 are all decided in one place.
  app.useGlobalFilters(
    new AllExceptionsFilter(app.get(HttpAdapterHost).httpAdapter),
  );

  // On SIGTERM: stop accepting, let in-flight requests finish, then release
  // the database (PrismaService.onApplicationShutdown). Without this Node,
  // as PID 1 in a container, ignores SIGTERM and every deploy waits for the
  // kill timeout.
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);

  // Keep idle connections open longer than the load balancer does (60 s by
  // default on an ALB). If the server closes first, the balancer can send a
  // request down a connection that is already gone: a sporadic 502.
  const server = app.getHttpServer() as {
    keepAliveTimeout: number;
    headersTimeout: number;
  };
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}
