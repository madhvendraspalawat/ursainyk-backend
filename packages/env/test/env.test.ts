// Pinned: what the API and the worker refuse to start with (ADR-0017). A
// failing test here means the production posture changed.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  EnvError,
  isStrict,
  loadApiEnv,
  loadWorkerEnv,
  s3ClientOptions,
  type RawEnv,
} from '../src';

const SECRET = 'k'.repeat(40);

const API_PROD: RawEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://app:pw@db.internal:5432/ursainyk',
  JWT_ACCESS_SECRET: SECRET,
  S3_BUCKET: 'ursainyk-documents',
  S3_REGION: 'ap-south-1',
  PORTAL_BASE_URL: 'https://portal.example.in',
  MSG91_AUTH_KEY: 'authkey',
  MSG91_TEMPLATE_ID: 'template',
  CORS_ALLOWED_ORIGINS: 'https://portal.example.in,https://admin.example.in',
};

const WORKER_PROD: RawEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://app:pw@db.internal:5432/ursainyk',
  REDIS_URL: 'rediss://cache.internal:6379',
  S3_BUCKET: 'ursainyk-documents',
  S3_REGION: 'ap-south-1',
  SMTP_HOST: 'email-smtp.ap-south-1.amazonaws.com',
  SMTP_FROM: 'no-reply@example.in',
  SMTP_USER: 'smtp-user',
  SMTP_PASS: 'smtp-pass',
  MSG91_AUTH_KEY: 'authkey',
  MSG91_NOTIFY_TEMPLATE_ID: 'template',
  SECURITY_ALERT_EMAIL: 'security@example.in',
  PORTAL_BASE_URL: 'https://portal.example.in/',
  GEMINI_API_KEY: 'key',
};

const without = (env: RawEnv, ...names: string[]): RawEnv => {
  const copy = { ...env };
  for (const n of names) delete copy[n];
  return copy;
};

/** The problems reported for an environment, or [] if it loads. */
function problems(load: (e: RawEnv) => unknown, env: RawEnv): string[] {
  try {
    load(env);
    return [];
  } catch (e) {
    assert.ok(e instanceof EnvError, `expected EnvError, got ${String(e)}`);
    return e.problems;
  }
}

test('strict is the default: only development and test relax the rules', () => {
  assert.equal(isStrict({ NODE_ENV: 'production' }), true);
  assert.equal(isStrict({ NODE_ENV: 'staging' }), true);
  assert.equal(isStrict({}), true); // an image started with nothing set
  assert.equal(isStrict({ NODE_ENV: '' }), true);
  assert.equal(isStrict({ NODE_ENV: 'development' }), false);
  assert.equal(isStrict({ NODE_ENV: 'test' }), false);
});

test('api: a complete production environment loads', () => {
  const env = loadApiEnv(API_PROD);
  assert.equal(env.strict, true);
  assert.equal(env.adminMfaEnforce, true);
  assert.equal(env.trustProxyHops, 1);
  assert.equal(env.throttleDisabled, false);
  assert.deepEqual(env.corsAllowedOrigins, [
    'https://portal.example.in',
    'https://admin.example.in',
  ]);
  assert.deepEqual(env.s3, { bucket: 'ursainyk-documents', region: 'ap-south-1' });
  assert.deepEqual(env.msg91, { authKey: 'authkey', templateId: 'template' });
  assert.deepEqual(env.otpAllowedPrefixes, ['+91']); // India only unless configured
  assert.equal(env.otpHourlyCeiling, 500);
});

test('api: sign-in code destinations are configurable but never open in production', () => {
  assert.deepEqual(
    loadApiEnv({ ...API_PROD, OTP_ALLOWED_PREFIXES: '+91, +971' }).otpAllowedPrefixes,
    ['+91', '+971'],
  );
  assert.equal(problems(loadApiEnv, { ...API_PROD, OTP_ALLOWED_PREFIXES: '91' }).length, 1);
  assert.equal(problems(loadApiEnv, { ...API_PROD, OTP_ALLOWED_PREFIXES: ' , ' }).length, 1);
  assert.deepEqual(loadApiEnv({ NODE_ENV: 'development' }).otpAllowedPrefixes, []); // any, locally
});

test('api: with nothing set at all it refuses, naming every missing variable', () => {
  const p = problems(loadApiEnv, {});
  for (const name of [
    'DATABASE_URL',
    'JWT_ACCESS_SECRET',
    'S3_BUCKET',
    'S3_REGION',
    'PORTAL_BASE_URL',
    'MSG91_AUTH_KEY',
    'MSG91_TEMPLATE_ID',
    'CORS_ALLOWED_ORIGINS',
  ])
    assert.ok(
      p.some((line) => line.startsWith(`${name} is required`)),
      `${name} not reported in: ${p.join(' | ')}`,
    );
});

test('api: each required variable is required on its own', () => {
  for (const name of [
    'DATABASE_URL',
    'JWT_ACCESS_SECRET',
    'S3_BUCKET',
    'S3_REGION',
    'PORTAL_BASE_URL',
    'MSG91_AUTH_KEY',
    'MSG91_TEMPLATE_ID',
    'CORS_ALLOWED_ORIGINS',
  ])
    assert.deepEqual(problems(loadApiEnv, without(API_PROD, name)), [
      `${name} is required`,
    ]);
});

test('api: weak and placeholder secrets are refused', () => {
  assert.deepEqual(
    problems(loadApiEnv, { ...API_PROD, JWT_ACCESS_SECRET: 'change-me' }),
    ['JWT_ACCESS_SECRET is a placeholder value'],
  );
  assert.deepEqual(
    problems(loadApiEnv, { ...API_PROD, JWT_ACCESS_SECRET: 'short-but-real' }),
    ['JWT_ACCESS_SECRET must be at least 32 characters'],
  );
});

test('api: development switches and dev storage settings are refused in production', () => {
  assert.deepEqual(problems(loadApiEnv, { ...API_PROD, THROTTLE_DISABLED: '1' }), [
    'THROTTLE_DISABLED is a development switch and must not be set',
  ]);
  assert.deepEqual(problems(loadApiEnv, { ...API_PROD, SMTP_DISABLED: '1' }), [
    'SMTP_DISABLED is a development switch and must not be set',
  ]);
  assert.deepEqual(
    problems(loadApiEnv, { ...API_PROD, ADMIN_MFA_ENFORCE: '0' }),
    ['ADMIN_MFA_ENFORCE cannot be turned off'],
  );
  const s3 = problems(loadApiEnv, {
    ...API_PROD,
    S3_ENDPOINT: 'http://localhost:9000',
    S3_ACCESS_KEY_ID: 'minio',
    S3_SECRET_ACCESS_KEY: 'minio12345',
  });
  assert.equal(s3.length, 3);
  assert.ok(s3.every((line) => line.includes('must not be set')));
});

test('api: web origins and the portal URL must be exact https origins in production', () => {
  for (const bad of ['*', 'http://portal.example.in', 'https://portal.example.in/', 'portal.example.in'])
    assert.equal(
      problems(loadApiEnv, { ...API_PROD, CORS_ALLOWED_ORIGINS: bad }).length,
      1,
      `accepted origin ${bad}`,
    );
  assert.deepEqual(
    problems(loadApiEnv, { ...API_PROD, PORTAL_BASE_URL: 'http://portal.example.in' }),
    ['PORTAL_BASE_URL must be a URL starting with https://'],
  );
});

test('errors name variables and never echo their values', () => {
  const secretValue = 'hunter2-leaked';
  try {
    loadApiEnv({ ...API_PROD, JWT_ACCESS_SECRET: secretValue, DATABASE_URL: 'not a url with pw' });
    assert.fail('should have thrown');
  } catch (e) {
    assert.ok(e instanceof EnvError);
    assert.ok(!e.message.includes(secretValue));
    assert.ok(!e.message.includes('not a url with pw'));
    assert.ok(e.message.includes('JWT_ACCESS_SECRET'));
    assert.ok(e.message.startsWith('api: invalid configuration'));
  }
});

test('api: development and test run with no environment at all', () => {
  for (const NODE_ENV of ['development', 'test']) {
    const env = loadApiEnv({ NODE_ENV });
    assert.equal(env.strict, false);
    assert.equal(env.adminMfaEnforce, false);
    assert.equal(env.trustProxyHops, 0);
    assert.equal(env.msg91, null);
    assert.equal(env.portalBaseUrl, null);
    assert.deepEqual(env.corsAllowedOrigins, []);
    assert.equal(env.s3.endpoint, 'http://localhost:9000');
    assert.ok(env.jwtAccessSecret.length >= 32);
  }
  const dev = loadApiEnv({
    NODE_ENV: 'test',
    THROTTLE_DISABLED: '1',
    SMTP_DISABLED: '1',
    ADMIN_MFA_ENFORCE: '1',
    PORTAL_BASE_URL: 'http://portal.e2e.local/',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3001',
  });
  assert.equal(dev.throttleDisabled, true);
  assert.equal(dev.smtpDisabled, true);
  assert.equal(dev.adminMfaEnforce, true);
  assert.equal(dev.portalBaseUrl, 'http://portal.e2e.local'); // trailing slash dropped
  assert.deepEqual(dev.corsAllowedOrigins, ['http://localhost:3001']);
});

test('worker: a complete production environment loads; each variable is required', () => {
  const env = loadWorkerEnv(WORKER_PROD);
  assert.equal(env.strict, true);
  assert.equal(env.smtp.port, 587);
  assert.equal(env.smtp.user, 'smtp-user');
  // The worker builds the emailed set-password link from this.
  assert.equal(env.portalBaseUrl, 'https://portal.example.in');
  for (const name of [
    'DATABASE_URL',
    'REDIS_URL',
    'S3_BUCKET',
    'S3_REGION',
    'SMTP_HOST',
    'SMTP_FROM',
    'SMTP_USER',
    'SMTP_PASS',
    'MSG91_AUTH_KEY',
    'MSG91_NOTIFY_TEMPLATE_ID',
    'SECURITY_ALERT_EMAIL',
    'PORTAL_BASE_URL',
    'GEMINI_API_KEY',
  ])
    assert.deepEqual(problems(loadWorkerEnv, without(WORKER_PROD, name)), [
      `${name} is required`,
    ]);
});

test('worker: development runs with no environment; the stub parser is dev only', () => {
  const env = loadWorkerEnv({ NODE_ENV: 'development' });
  assert.equal(env.redisUrl, 'redis://localhost:6379');
  assert.equal(env.geminiApiKey, null);
  assert.equal(env.securityAlertEmail, null);
  assert.equal(env.smtp.port, 1025);
});

test('s3 client options: task role in production, MinIO in development', () => {
  const prod = s3ClientOptions(loadApiEnv(API_PROD).s3);
  assert.deepEqual(Object.keys(prod).sort(), [
    'region',
    'requestChecksumCalculation',
    'responseChecksumValidation',
  ]);
  const dev = s3ClientOptions(loadApiEnv({ NODE_ENV: 'development' }).s3);
  assert.equal(dev.endpoint, 'http://localhost:9000');
  assert.equal(dev.forcePathStyle, true);
  assert.equal(dev.credentials?.accessKeyId, 'minio');
});

test('sentry: off unless SENTRY_DSN is set, in every environment; a DSN must be https', () => {
  assert.equal(loadApiEnv(API_PROD).sentry, null);
  assert.equal(loadWorkerEnv(WORKER_PROD).sentry, null);
  assert.equal(loadApiEnv({ NODE_ENV: 'development' }).sentry, null);

  const dsn = 'https://key@o1.ingest.sentry.io/1';
  assert.deepEqual(loadApiEnv({ ...API_PROD, SENTRY_DSN: dsn }).sentry, {
    dsn,
    environment: 'production',
    release: null,
  });
  assert.deepEqual(
    loadWorkerEnv({
      ...WORKER_PROD,
      SENTRY_DSN: dsn,
      SENTRY_ENVIRONMENT: 'staging',
      SENTRY_RELEASE: 'abc123',
    }).sentry,
    { dsn, environment: 'staging', release: 'abc123' },
  );
  assert.deepEqual(
    problems(loadApiEnv, { ...API_PROD, SENTRY_DSN: 'http://key@host/1' }),
    ['SENTRY_DSN must be a URL starting with https://'],
  );
});
