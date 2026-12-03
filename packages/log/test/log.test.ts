import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createLogger,
  describeError,
  redact,
  redactValue,
  scrubEvent,
} from '../src';

test('redact masks phone numbers in every form they are logged in', () => {
  assert.equal(redact('sent to +919876543210 ok'), 'sent to [phone…10] ok');
  assert.equal(redact('mobiles=919876543210'), 'mobiles=[phone…10]');
  assert.equal(redact('call 9876543210'), 'call [phone…10]');
});

test('redact leaves ordinary numbers and identifiers alone', () => {
  const line =
    'job 0193f2a4-7c1e-7b3a-9d2e-4f5a6b7c8d9e took 1532ms at 1764749000000 status 200';
  assert.equal(redact(line), line);
});

test('redact masks email addresses but keeps the domain', () => {
  assert.equal(
    redact('user first.admin@example.in not found'),
    'user [email@example.in] not found',
  );
});

test('redact masks tokens: JWTs, bearer headers, key=value, URL passwords', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123_-';
  assert.equal(redact(`got ${jwt}`), 'got [token]');
  assert.equal(redact('Authorization: Bearer abc.def-ghi'), 'Authorization: Bearer [token]');
  assert.equal(
    redact('https://portal.example.in/set-password?token=Zm9vYmFy&x=1'),
    'https://portal.example.in/set-password?token=[redacted]&x=1',
  );
  assert.equal(
    redact('postgresql://app:s3cr3t@db.internal:5432/app'),
    'postgresql://app:[redacted]@db.internal:5432/app',
  );
});

test('redactValue blanks secret-named keys and redacts nested strings', () => {
  assert.deepEqual(
    redactValue({
      userId: 'u1',
      password: 'hunter2',
      link: 'https://x/y',
      nested: { note: 'mail a@b.in', refreshToken: 'r' },
      list: ['+919876543210'],
      big: 12n,
    }),
    {
      userId: 'u1',
      password: '[redacted]',
      link: '[redacted]',
      nested: { note: 'mail [email@b.in]', refreshToken: '[redacted]' },
      list: ['[phone…10]'],
      big: '12',
    },
  );
});

test('describeError redacts an ordinary message and keeps stack frames', () => {
  const d = describeError(new Error('no user for +919876543210'));
  assert.equal(d.errorName, 'Error');
  assert.equal(d.errorMessage, 'no user for [phone…10]');
  assert.match(d.stack ?? '', /^\s+at /);
  assert.doesNotMatch(d.stack ?? '', /9876543210/);
});

test('describeError never logs a database client message: it quotes query arguments', () => {
  class PrismaClientKnownRequestError extends Error {
    code = 'P2002';
    constructor() {
      super('Invalid `prisma.user.create()` invocation: { email: "a@b.in" }');
      this.name = 'PrismaClientKnownRequestError';
    }
  }
  const d = describeError(new PrismaClientKnownRequestError());
  assert.equal(d.errorName, 'PrismaClientKnownRequestError');
  assert.equal(d.errorCode, 'P2002');
  assert.equal(d.errorMessage, undefined);
  assert.doesNotMatch(JSON.stringify(d), /a@b\.in|invocation/);
});

test('describeError copes with a thrown non-error', () => {
  assert.deepEqual(describeError('boom a@b.in'), {
    errorName: 'string',
    errorMessage: 'boom [email@b.in]',
  });
});

test('createLogger writes one JSON object per line, redacted', () => {
  const lines: [string, string][] = [];
  const log = createLogger({
    service: 'worker',
    json: true,
    write: (line, level) => lines.push([line, level]),
  });
  log.info('sent to +919876543210', { queue: 'notifications', token: 'abc' });
  log.error('failed', { error: new Error('bad a@b.in') });
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0][0]) as Record<string, unknown>;
  assert.equal(first.level, 'info');
  assert.equal(first.service, 'worker');
  assert.equal(first.message, 'sent to [phone…10]');
  assert.equal(first.queue, 'notifications');
  assert.equal(first.token, '[redacted]');
  assert.equal(typeof first.timestamp, 'string');
  const second = JSON.parse(lines[1][0]) as { error: { errorMessage: string } };
  assert.equal(lines[1][1], 'error');
  assert.equal(second.error.errorMessage, 'bad [email@b.in]');
});

test('createLogger without json writes a readable line, still redacted', () => {
  const lines: string[] = [];
  const log = createLogger({ service: 'worker', json: false, write: (l) => lines.push(l) });
  log.warn('retry for a@b.in', { attempt: 2 });
  assert.equal(lines[0], '[worker] warn retry for [email@b.in] attempt=2');
});

test('scrubEvent removes everything about the caller and the machine', () => {
  const event = scrubEvent({
    message: 'failed for a@b.in',
    user: { id: 'u1', ip_address: '10.0.0.1', email: 'a@b.in' },
    request: { url: '/x?token=abc', headers: { authorization: 'Bearer x' }, data: '{}' },
    breadcrumbs: [{ message: 'otp 123456' }],
    extra: { body: { phone: '+919876543210' } },
    server_name: 'ip-10-0-0-1',
    modules: { express: '5' },
    contexts: { runtime: { name: 'node' }, trace: { trace_id: 't' }, device: { arch: 'arm64' }, os: {} },
    tags: {
      requestId: 'req-12345678',
      route: '/identity/users/:id',
      queue: 'notifications',
      phone: '+919876543210',
      nested: { a: 1 },
    },
    exception: {
      values: [
        {
          type: 'Error',
          value: 'no user for +919876543210',
          stacktrace: {
            frames: [
              {
                filename: 'a.js',
                function: 'f',
                lineno: 3,
                vars: { password: 'x' },
                context_line: 'const password = "x"',
                pre_context: ['a'],
                post_context: ['b'],
              },
            ],
          },
        },
      ],
    },
  });
  assert.deepEqual(event, {
    message: 'failed for [email@b.in]',
    contexts: { runtime: { name: 'node' }, trace: { trace_id: 't' } },
    tags: {
      requestId: 'req-12345678',
      route: '/identity/users/:id',
      queue: 'notifications',
    },
    exception: {
      values: [
        {
          type: 'Error',
          value: 'no user for [phone…10]',
          stacktrace: { frames: [{ filename: 'a.js', function: 'f', lineno: 3 }] },
        },
      ],
    },
  });
});

test('scrubEvent withholds a database client message entirely', () => {
  const event = scrubEvent({
    exception: {
      values: [
        {
          type: 'PrismaClientKnownRequestError',
          value: 'Invalid `prisma.user.create()` invocation: { email: "a@b.in" }',
        },
      ],
    },
  });
  assert.equal(event.exception.values[0].value, '[database error: message withheld]');
  assert.doesNotMatch(JSON.stringify(event), /a@b\.in|invocation/);
});

