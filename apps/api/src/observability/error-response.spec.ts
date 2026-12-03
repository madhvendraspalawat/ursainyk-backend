import { z } from 'zod';
import { errorBody, isClientHttpError, prismaCode } from './error-response';
import { buildLogObject } from './json-logger';
import { requestContext } from './request-context';
import { routePattern } from './http-logging';
import type { Request } from 'express';

function prismaError(code: string): Error {
  const e = new Error(
    'Unique constraint failed on the fields: (`email`) { email: "a@b.in" }',
  );
  e.name = 'PrismaClientKnownRequestError';
  Object.assign(e, { code, meta: { target: ['email'] } });
  return e;
}

describe('errorBody', () => {
  it('maps a validation error to 400 with issues that describe the schema only', () => {
    const result = z
      .object({ phone: z.string().min(10) })
      .safeParse({ phone: '98765' });
    const body = errorBody(result.error);
    expect(body.statusCode).toBe(400);
    expect(body.message).toBe('validation failed');
    expect(body.issues?.[0].path).toBe('phone');
    expect(JSON.stringify(body)).not.toContain('98765');
  });

  it('maps a duplicate to 409 without naming the field or the value', () => {
    const body = errorBody(prismaError('P2002'), 'req-12345678');
    expect(body).toEqual({
      statusCode: 409,
      error: 'Conflict',
      message: 'already exists',
    });
    expect(JSON.stringify(body)).not.toMatch(/email|a@b\.in/);
  });

  it('maps a missing row to 404', () => {
    expect(errorBody(prismaError('P2025')).statusCode).toBe(404);
  });

  it('maps anything else to a generic 500 carrying only the request id', () => {
    const body = errorBody(
      new Error('connect ECONNREFUSED db.internal for +919876543210'),
      'req-12345678',
    );
    expect(body).toEqual({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'internal error',
      requestId: 'req-12345678',
    });
    expect(errorBody(prismaError('P2003')).statusCode).toBe(500);
    expect(errorBody('a thrown string').statusCode).toBe(500);
  });

  it('tells Prisma errors and middleware 4xx errors apart', () => {
    expect(prismaCode(prismaError('P2002'))).toBe('P2002');
    expect(prismaCode(new Error('x'))).toBeUndefined();
    expect(isClientHttpError({ statusCode: 413, message: 'too large' })).toBe(
      true,
    );
    expect(isClientHttpError({ statusCode: 500 })).toBe(false);
    expect(isClientHttpError(new Error('x'))).toBe(false);
  });
});

describe('buildLogObject', () => {
  it('redacts a string message and its stack', () => {
    const line = buildLogObject('otp for +919876543210 sent to a@b.in', {
      context: 'AuthService',
      logLevel: 'log',
      errorStack: 'Error: token=abc123\n    at x (y.js:1:1)',
    });
    expect(line).toMatchObject({
      level: 'info',
      service: 'api',
      context: 'AuthService',
      message: 'otp for [phone…10] sent to [email@b.in]',
    });
    expect(line.stack).toBe('Error: token=[redacted]\n    at x (y.js:1:1)');
    expect(typeof line.timestamp).toBe('string');
  });

  it('spreads an object message into fields and blanks secret-named keys', () => {
    const line = buildLogObject(
      { message: 'request', method: 'GET', status: 200, token: 'abc' },
      { logLevel: 'warn' },
    );
    expect(line).toMatchObject({
      level: 'warn',
      message: 'request',
      method: 'GET',
      status: 200,
      token: '[redacted]',
    });
  });

  it('adds the request id and, once authenticated, the user id', () => {
    const req = {} as Request;
    requestContext.run({ requestId: 'req-12345678', req }, () => {
      expect(buildLogObject('a', { logLevel: 'log' })).toMatchObject({
        requestId: 'req-12345678',
      });
      expect(buildLogObject('a', { logLevel: 'log' }).userId).toBeUndefined();
      Object.assign(req, { user: { userId: 'user-1' } });
      expect(buildLogObject('a', { logLevel: 'log' })).toMatchObject({
        requestId: 'req-12345678',
        userId: 'user-1',
      });
    });
    expect(buildLogObject('a', { logLevel: 'log' }).requestId).toBeUndefined();
  });
});

describe('routePattern', () => {
  it('is the declared route, never the requested URL', () => {
    expect(
      routePattern({
        baseUrl: '',
        route: { path: '/identity/users/:id' },
        originalUrl: '/identity/users/123?x=1',
      } as unknown as Request),
    ).toBe('/identity/users/:id');
    expect(
      routePattern({ originalUrl: '/nope?phone=1' } as unknown as Request),
    ).toBe('(unmatched)');
  });
});
