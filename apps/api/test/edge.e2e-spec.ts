import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/prisma/prisma.service';
import { createApp, RUN, teardown } from './helpers';

const PORTAL = 'https://portal.e2e.example';

/**
 * The HTTP edge (ADR-0017): what configureApp sets up for every request,
 * tested through the same function main.ts calls.
 */
describe('http edge (e2e)', () => {
  describe('headers, CORS and health', () => {
    let app: INestApplication<App>;
    let http: App;

    beforeAll(async () => {
      app = await createApp({
        // The limiter is ON here, to prove health is exempt from it.
        env: { corsAllowedOrigins: [PORTAL], throttleDisabled: false },
      });
      http = app.getHttpServer();
    });
    afterAll(async () => {
      await teardown(app);
    });

    it('every response carries the security headers and nothing that names the stack', async () => {
      const res = await request(http).get('/health').expect(200);
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'none';frame-ancestors 'none'",
      );
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBeDefined();
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-powered-by']).toBeUndefined();
      // Only sent in production, where TLS is terminated in front of the API.
      expect(res.headers['strict-transport-security']).toBeUndefined();
    });

    it('a browser on a listed origin may call the API; any other origin gets no permission', async () => {
      const allowed = await request(http)
        .options('/auth/login')
        .set('Origin', PORTAL)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization,content-type')
        .expect(204);
      expect(allowed.headers['access-control-allow-origin']).toBe(PORTAL);
      expect(allowed.headers['access-control-allow-headers']).toMatch(
        /Authorization/i,
      );
      // Bearer tokens, not cookies: credentials are never allowed.
      expect(
        allowed.headers['access-control-allow-credentials'],
      ).toBeUndefined();

      for (const origin of [
        'https://evil.example',
        `${PORTAL}.evil.example`, // not a prefix match
        'http://portal.e2e.example', // scheme matters
      ]) {
        const res = await request(http)
          .options('/auth/login')
          .set('Origin', origin)
          .set('Access-Control-Request-Method', 'POST');
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
      }
    });

    it('a request with no Origin (the mobile app) is unaffected by CORS', async () => {
      const res = await request(http).get('/health').expect(200);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('/health and /ready answer without a token and say nothing more than up or not', async () => {
      const health = await request(http).get('/health').expect(200);
      expect(health.body).toEqual({ status: 'ok' });
      const ready = await request(http).get('/ready').expect(200);
      expect(ready.body).toEqual({ status: 'ok' });
    });

    it('/ready answers 503 with no detail when the database does not', async () => {
      const spy = jest
        .spyOn(app.get(PrismaService), 'ready')
        .mockResolvedValueOnce(false);
      try {
        const res = await request(http).get('/ready').expect(503);
        expect(res.body).toEqual({ status: 'unavailable' });
      } finally {
        spy.mockRestore();
      }
      await request(http).get('/health').expect(200); // liveness is unaffected
    });

    it('health checks are never rate limited', async () => {
      const results = await Promise.all(
        Array.from({ length: 40 }, () => request(http).get('/health')),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
    });

    it('the placeholder root route is gone', async () => {
      await request(http).get('/').expect(404);
    });
  });

  describe('client address behind a load balancer', () => {
    const attempt = (http: App, forwardedFor: string) =>
      request(http)
        .post('/auth/login')
        .set('X-Forwarded-For', forwardedFor)
        .send({ email: `nobody-${RUN}@dev.local`, password: 'wrong-password' });

    it('with no trusted proxy, X-Forwarded-For is ignored: a client cannot pick its own address', async () => {
      const app = await createApp({
        env: { throttleDisabled: false, trustProxyHops: 0 },
      });
      try {
        const http = app.getHttpServer();
        const statuses: number[] = [];
        // Login allows 5 a minute per address. Each call claims a new address.
        for (let i = 0; i < 6; i++)
          statuses.push((await attempt(http, `203.0.113.${i + 1}`)).status);
        expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
      } finally {
        await teardown(app);
      }
    });

    it('with one trusted proxy, the address it appended is the client: limits are per real client', async () => {
      const app = await createApp({
        env: { throttleDisabled: false, trustProxyHops: 1 },
      });
      try {
        const http = app.getHttpServer();
        // Six different clients behind the balancer: none is limited.
        for (let i = 0; i < 6; i++)
          expect((await attempt(http, `198.51.100.${i + 1}`)).status).toBe(401);
        // One client, six times: the sixth is limited. An address the
        // client put in front of the balancer's entry changes nothing.
        const statuses: number[] = [];
        for (let i = 0; i < 6; i++)
          statuses.push(
            (await attempt(http, `10.9.9.${i}, 198.51.100.200`)).status,
          );
        expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
      } finally {
        await teardown(app);
      }
    });
  });

  describe('shutdown', () => {
    it('closing the app stops the server and then releases the database', async () => {
      const app = await createApp();
      const prisma = app.get(PrismaService);
      await request(app.getHttpServer()).get('/ready').expect(200);
      const order: string[] = [];
      const server = app.getHttpServer() as unknown as {
        listening: boolean;
        keepAliveTimeout: number;
        headersTimeout: number;
      };
      expect(server.keepAliveTimeout).toBe(65_000);
      expect(server.headersTimeout).toBe(66_000);
      const realDisconnect = prisma.db.$disconnect.bind(prisma.db);
      const disconnect = jest
        .spyOn(prisma.db, '$disconnect')
        .mockImplementation(() => {
          // By the time the database is released the server must be down,
          // so no in-flight request can lose it.
          order.push(
            server.listening ? 'db-while-listening' : 'db-after-server',
          );
          return realDisconnect();
        });
      await app.close();
      expect(order).toEqual(['db-after-server']);
      disconnect.mockRestore();
    });
  });
});
