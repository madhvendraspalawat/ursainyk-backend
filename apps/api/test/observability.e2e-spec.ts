import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuthService } from '../src/modules/identity/auth.service';
import { createApp, db, login, RUN, teardown } from './helpers';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Request ids and the one exception filter (ADR-0019): what a caller sees
 * when something goes wrong, and that it never includes the cause.
 */
describe('observability (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await teardown(app);
  });

  describe('request id', () => {
    it('is generated when the caller sends none, on every kind of response', async () => {
      const ok = await request(http).get('/health').expect(200);
      expect(ok.headers['x-request-id']).toMatch(UUID);
      const unauthenticated = await request(http).get('/auth/me').expect(401);
      expect(unauthenticated.headers['x-request-id']).toMatch(UUID);
      const missing = await request(http).get('/no-such-route').expect(404);
      expect(missing.headers['x-request-id']).toMatch(UUID);
      expect(ok.headers['x-request-id']).not.toBe(
        unauthenticated.headers['x-request-id'],
      );
    });

    it('keeps a well-formed id from the caller and replaces anything else', async () => {
      const kept = await request(http)
        .get('/health')
        .set('X-Request-Id', 'lb-trace_0123.abcDEF')
        .expect(200);
      expect(kept.headers['x-request-id']).toBe('lb-trace_0123.abcDEF');

      for (const bad of [
        'short',
        'has spaces in it',
        '<script>alert(1)</script>',
        'x'.repeat(65),
      ]) {
        const res = await request(http)
          .get('/health')
          .set('X-Request-Id', bad)
          .expect(200);
        expect(res.headers['x-request-id']).toMatch(UUID);
      }
    });
  });

  describe('errors', () => {
    it('a validation failure is a 400 that describes the schema, not the payload', async () => {
      const res = await request(http)
        .post('/auth/login')
        .send({ email: 'not-an-email', password: 'secret-value-123' })
        .expect(400);
      expect(res.body).toMatchObject({
        statusCode: 400,
        error: 'Bad Request',
        message: 'validation failed',
      });
      expect((res.body as { issues: { path: string }[] }).issues[0].path).toBe(
        'email',
      );
      expect(JSON.stringify(res.body)).not.toContain('secret-value-123');
    });

    it('a duplicate is a 409 that does not say which field collided', async () => {
      const root = await login(app, 'root@dev.local');
      const body = {
        email: `dup-${RUN}@e2e.local`,
        name: 'Duplicate E2E',
        roles: ['OPS'],
      };
      await request(http)
        .post('/identity/users')
        .set('authorization', `Bearer ${root}`)
        .send(body)
        .expect(201);
      const res = await request(http)
        .post('/identity/users')
        .set('authorization', `Bearer ${root}`)
        .send(body)
        .expect(409);
      expect(res.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: 'already exists',
      });
      expect(await db().user.count({ where: { email: body.email } })).toBe(1);
    });

    it('an unexpected failure is a generic 500 carrying only the request id', async () => {
      jest
        .spyOn(app.get(AuthService), 'refresh')
        .mockRejectedValueOnce(
          new Error('connection refused by db.internal for +919876543210'),
        );
      const res = await request(http)
        .post('/auth/refresh')
        .send({ refreshToken: 'r'.repeat(64) })
        .expect(500);
      expect(res.body).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'internal error',
        requestId: res.headers['x-request-id'],
      });
      expect(res.headers['x-request-id']).toMatch(UUID);
    });

    it('an HTTP error passes through unchanged', async () => {
      const res = await request(http)
        .post('/auth/login')
        .send({
          email: `nobody-${RUN}@e2e.local`,
          password: 'wrong-password-1',
        })
        .expect(401);
      expect(res.body).toMatchObject({ statusCode: 401 });
      expect((res.body as { requestId?: string }).requestId).toBeUndefined();
    });
  });

  it('two first sign-in requests for one new phone at once both get the usual answer, and one account exists', async () => {
    const phone = `+9197${RUN}5`;
    const answers = await Promise.all(
      [1, 2, 3].map(() =>
        request(http).post('/auth/otp/request').send({ phone }),
      ),
    );
    for (const res of answers) {
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'sent' });
    }
    expect(await db().user.count({ where: { phone } })).toBe(1);
  });
});
