// @ursainyk/env — runtime configuration (ADR-0017).
//
// The environment is read and validated ONCE, at boot, by the API and by the
// worker. Nothing else reads process.env for settings that matter.
//
// Two postures:
//   strict — production rules: every secret and endpoint must be set, weak or
//            placeholder values are refused, development switches are refused.
//   dev    — local defaults matching docker-compose, so `pnpm dev` and the
//            test suites run with no setup.
//
// Strict is the default. Only NODE_ENV=development or NODE_ENV=test selects
// dev, so an image built or started with nothing set fails closed instead of
// quietly running with development defaults.
//
// Pure: takes the environment as an argument, returns a value or throws
// EnvError. Error text names variables, never their values.
import { z } from 'zod';

export type RawEnv = Record<string, string | undefined>;

export function isStrict(env: RawEnv): boolean {
  return env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test';
}

/** Thrown when the environment does not satisfy the rules. Safe to print: it carries no values. */
export class EnvError extends Error {
  constructor(
    readonly service: string,
    readonly problems: string[],
  ) {
    super(
      `${service}: invalid configuration\n` +
        problems.map((p) => `  - ${p}`).join('\n'),
    );
    this.name = 'EnvError';
  }
}

export interface S3Env {
  bucket: string;
  region: string;
  /** Dev only (MinIO). Never set in strict mode. */
  endpoint?: string;
  /** Dev only. In strict mode the AWS SDK uses the task role. */
  accessKeyId?: string;
  secretAccessKey?: string;
}

/**
 * Error reporting (ADR-0020). Null when SENTRY_DSN is unset: the SDK is then
 * never initialised, in any environment.
 */
export interface SentryEnv {
  dsn: string;
  environment: string;
  release: string | null;
}

export interface ApiEnv {
  strict: boolean;
  sentry: SentryEnv | null;
  port: number;
  databaseUrl: string;
  jwtAccessSecret: string;
  s3: S3Env;
  /** Portal origin for set-password links. Always set in strict mode. */
  portalBaseUrl: string | null;
  /** SMS provider for sign-in codes. Always set in strict mode. */
  msg91: { authKey: string; templateId: string } | null;
  /** Dev switch: return a temporary password instead of emailing a link. */
  smtpDisabled: boolean;
  /** Dev/test switch: turn the rate limiter off. */
  throttleDisabled: boolean;
  /** Refuse head-office logins without a verified authenticator. Always true in strict mode. */
  adminMfaEnforce: boolean;
  /** Exact web origins allowed to call the API from a browser. */
  corsAllowedOrigins: string[];
  /** Reverse proxies in front of the API whose X-Forwarded-For entry is trusted. */
  trustProxyHops: number;
  /** Ceiling on sign-in codes sent per hour across all phone numbers. */
  otpHourlyCeiling: number;
  /**
   * Phone prefixes a sign-in code may be sent to. Empty means any. Strict
   * default: India only, so the SMS bill cannot be run up on foreign numbers.
   */
  otpAllowedPrefixes: string[];
}

export interface WorkerEnv {
  strict: boolean;
  sentry: SentryEnv | null;
  databaseUrl: string;
  redisUrl: string;
  s3: S3Env;
  smtp: {
    host: string;
    port: number;
    from: string;
    /** Always set in strict mode: the alert mail must be able to authenticate. */
    user: string | null;
    pass: string | null;
    disabled: boolean;
  };
  msg91Notify: { authKey: string; templateId: string } | null;
  /** Where the broken-audit-chain alarm is sent. Always set in strict mode. */
  securityAlertEmail: string | null;
  /**
   * Portal origin. The worker builds the set-password link it emails, so
   * the token never rests in the outbox or the queue. Always set in strict mode.
   */
  portalBaseUrl: string | null;
  /** Résumé parser key. Without it the deterministic stub runs: dev only. */
  geminiApiKey: string | null;
}

const DEV = {
  databaseUrl: 'postgresql://nabhahita:nabhahita@localhost:5432/nabhahita',
  redisUrl: 'redis://localhost:6379',
  // Long enough to be a valid HS256 key, named so nobody mistakes it for real.
  jwtAccessSecret: 'dev-only-jwt-secret-never-use-outside-local-development',
  s3Endpoint: 'http://localhost:9000',
  s3Bucket: 'nabhahita-documents',
  s3Region: 'ap-south-1',
  s3AccessKeyId: 'minio',
  s3SecretAccessKey: 'minio12345',
  smtpHost: 'localhost',
  smtpPort: 1025,
  smtpFrom: 'no-reply@ursainyk.local',
} as const;

/** Values people leave in place. Refused in strict mode wherever a secret is expected. */
const PLACEHOLDERS = new Set(['change-me', 'changeme', 'secret', 'password']);

const present = (v: string | undefined): v is string =>
  v !== undefined && v.trim() !== '';

/** Collects problems so one failed boot reports everything that is wrong. */
class Check {
  readonly problems: string[] = [];
  constructor(
    private readonly env: RawEnv,
    readonly strict: boolean,
  ) {}

  get(name: string): string | undefined {
    const v = this.env[name];
    return present(v) ? v.trim() : undefined;
  }

  /** Required in strict mode; falls back to `devDefault` otherwise. */
  required(name: string, devDefault: string): string {
    const v = this.get(name);
    if (v !== undefined) return v;
    if (this.strict) {
      this.problems.push(`${name} is required`);
      return '';
    }
    return devDefault;
  }

  /** Required in strict mode; null otherwise when unset. */
  requiredOrNull(name: string): string | null {
    const v = this.get(name);
    if (v !== undefined) return v;
    if (this.strict) this.problems.push(`${name} is required`);
    return null;
  }

  /** Must not be set at all in strict mode. */
  forbidden(name: string, why: string): void {
    if (this.strict && this.get(name) !== undefined)
      this.problems.push(`${name} must not be set (${why})`);
  }

  /** A development switch: '1' turns it on, and it is refused in strict mode. */
  devSwitch(name: string): boolean {
    const on = this.get(name) === '1';
    if (on && this.strict)
      this.problems.push(`${name} is a development switch and must not be set`);
    return on && !this.strict;
  }

  int(name: string, fallback: number, min: number, max: number): number {
    const v = this.get(name);
    if (v === undefined) return fallback;
    const parsed = z.coerce.number().int().min(min).max(max).safeParse(v);
    if (!parsed.success) {
      this.problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return parsed.data;
  }

  url(name: string, value: string, protocols: string[]): void {
    if (value === '') return; // already reported as missing
    let ok = false;
    try {
      ok = protocols.includes(new URL(value).protocol);
    } catch {
      ok = false;
    }
    if (!ok)
      this.problems.push(
        `${name} must be a URL starting with ${protocols.map((p) => `${p}//`).join(' or ')}`,
      );
  }

  done<T>(service: string, value: T): T {
    if (this.problems.length > 0) throw new EnvError(service, this.problems);
    return value;
  }
}

function s3Env(c: Check): S3Env {
  const bucket = c.required('S3_BUCKET', DEV.s3Bucket);
  const region = c.required('S3_REGION', DEV.s3Region);
  // In strict mode the SDK must find credentials itself (the task role) and
  // talk to real S3. A custom endpoint or static keys are a misconfiguration
  // there, not a convenience.
  c.forbidden('S3_ENDPOINT', 'production uses AWS S3');
  c.forbidden('S3_ACCESS_KEY_ID', 'production uses the task role');
  c.forbidden('S3_SECRET_ACCESS_KEY', 'production uses the task role');
  if (c.strict) return { bucket, region };
  return {
    bucket,
    region,
    endpoint: c.get('S3_ENDPOINT') ?? DEV.s3Endpoint,
    accessKeyId: c.get('S3_ACCESS_KEY_ID') ?? DEV.s3AccessKeyId,
    secretAccessKey: c.get('S3_SECRET_ACCESS_KEY') ?? DEV.s3SecretAccessKey,
  };
}

function databaseUrl(c: Check): string {
  const url = c.required('DATABASE_URL', DEV.databaseUrl);
  c.url('DATABASE_URL', url, ['postgresql:', 'postgres:']);
  return url;
}

/** Both or neither; both required in strict mode. */
function msg91(c: Check, templateVar: string) {
  const authKey = c.requiredOrNull('MSG91_AUTH_KEY');
  const templateId = c.requiredOrNull(templateVar);
  if (authKey && templateId) return { authKey, templateId };
  if (!c.strict && (authKey || templateId))
    c.problems.push(`MSG91_AUTH_KEY and ${templateVar} must be set together`);
  return null;
}

function corsOrigins(c: Check): string[] {
  const raw = c.get('CORS_ALLOWED_ORIGINS');
  if (raw === undefined) {
    if (c.strict) c.problems.push('CORS_ALLOWED_ORIGINS is required');
    return [];
  }
  const origins = raw
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o !== '');
  for (const origin of origins) {
    let ok = false;
    try {
      const u = new URL(origin);
      // An origin is scheme://host[:port], nothing more; '*' never parses.
      ok =
        u.origin === origin &&
        (u.protocol === 'https:' || (!c.strict && u.protocol === 'http:'));
    } catch {
      ok = false;
    }
    if (!ok)
      c.problems.push(
        `CORS_ALLOWED_ORIGINS has an entry that is not an exact ${c.strict ? 'https' : 'http(s)'} origin (entry ${origins.indexOf(origin) + 1})`,
      );
  }
  if (c.strict && origins.length === 0)
    c.problems.push('CORS_ALLOWED_ORIGINS must list at least one origin');
  return origins;
}

function otpPrefixes(c: Check): string[] {
  const raw = c.get('OTP_ALLOWED_PREFIXES');
  if (raw === undefined) return c.strict ? ['+91'] : [];
  const prefixes = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  if (prefixes.some((p) => !/^\+[1-9]\d{0,3}$/.test(p)))
    c.problems.push(
      'OTP_ALLOWED_PREFIXES must be a comma-separated list of country codes such as +91',
    );
  if (c.strict && prefixes.length === 0)
    c.problems.push('OTP_ALLOWED_PREFIXES must not be empty');
  return prefixes;
}

export function loadApiEnv(env: RawEnv): ApiEnv {
  const c = new Check(env, isStrict(env));

  const jwtAccessSecret = c.required('JWT_ACCESS_SECRET', DEV.jwtAccessSecret);
  if (c.strict && jwtAccessSecret !== '') {
    if (PLACEHOLDERS.has(jwtAccessSecret.toLowerCase()))
      c.problems.push('JWT_ACCESS_SECRET is a placeholder value');
    else if (jwtAccessSecret.length < 32)
      c.problems.push('JWT_ACCESS_SECRET must be at least 32 characters');
  }

  const value: ApiEnv = {
    strict: c.strict,
    sentry: sentryEnv(c),
    port: c.int('PORT', 3000, 1, 65535),
    databaseUrl: databaseUrl(c),
    jwtAccessSecret,
    s3: s3Env(c),
    portalBaseUrl: portalBaseUrl(c),
    msg91: msg91(c, 'MSG91_TEMPLATE_ID'),
    smtpDisabled: c.devSwitch('SMTP_DISABLED'),
    throttleDisabled: c.devSwitch('THROTTLE_DISABLED'),
    // Not a switch that can be turned off where it matters.
    adminMfaEnforce: c.strict || c.get('ADMIN_MFA_ENFORCE') === '1',
    corsAllowedOrigins: corsOrigins(c),
    trustProxyHops: c.int('TRUST_PROXY_HOPS', c.strict ? 1 : 0, 0, 5),
    otpHourlyCeiling: c.int('OTP_HOURLY_CEILING', 500, 1, 1_000_000),
    otpAllowedPrefixes: otpPrefixes(c),
  };
  if (c.strict && c.get('ADMIN_MFA_ENFORCE') === '0')
    c.problems.push('ADMIN_MFA_ENFORCE cannot be turned off');
  return c.done('api', value);
}

/** Optional everywhere. When set it must be an https DSN. */
function sentryEnv(c: Check): SentryEnv | null {
  const dsn = c.get('SENTRY_DSN');
  if (dsn === undefined) return null;
  c.url('SENTRY_DSN', dsn, ['https:']);
  return {
    dsn,
    environment:
      c.get('SENTRY_ENVIRONMENT') ?? (c.strict ? 'production' : 'development'),
    release: c.get('SENTRY_RELEASE') ?? null,
  };
}

/** Portal origin, without a trailing slash. Required and https in strict mode. */
function portalBaseUrl(c: Check): string | null {
  const value = c.requiredOrNull('PORTAL_BASE_URL');
  if (!value) return null;
  c.url('PORTAL_BASE_URL', value, c.strict ? ['https:'] : ['https:', 'http:']);
  return value.replace(/\/+$/, '');
}

export function loadWorkerEnv(env: RawEnv): WorkerEnv {
  const c = new Check(env, isStrict(env));

  const redisUrl = c.required('REDIS_URL', DEV.redisUrl);
  c.url('REDIS_URL', redisUrl, ['redis:', 'rediss:']);

  const value: WorkerEnv = {
    strict: c.strict,
    sentry: sentryEnv(c),
    databaseUrl: databaseUrl(c),
    redisUrl,
    s3: s3Env(c),
    smtp: {
      host: c.required('SMTP_HOST', DEV.smtpHost),
      port: c.int('SMTP_PORT', c.strict ? 587 : DEV.smtpPort, 1, 65535),
      from: c.required('SMTP_FROM', DEV.smtpFrom),
      user: c.requiredOrNull('SMTP_USER'),
      pass: c.requiredOrNull('SMTP_PASS'),
      disabled: c.devSwitch('SMTP_DISABLED'),
    },
    msg91Notify: msg91(c, 'MSG91_NOTIFY_TEMPLATE_ID'),
    securityAlertEmail: c.requiredOrNull('SECURITY_ALERT_EMAIL'),
    portalBaseUrl: portalBaseUrl(c),
    geminiApiKey: c.requiredOrNull('GEMINI_API_KEY'),
  };
  return c.done('worker', value);
}

/**
 * Options for the AWS S3 client. Strict: region only, so the SDK resolves
 * credentials from the task role and talks to real S3. Dev: MinIO.
 *
 * Checksums are computed only when an operation requires them. The SDK's
 * newer default adds checksum parameters to presigned PUT URLs, which a
 * browser upload does not satisfy.
 */
export function s3ClientOptions(s3: S3Env) {
  const base = {
    region: s3.region,
    requestChecksumCalculation: 'WHEN_REQUIRED' as const,
    responseChecksumValidation: 'WHEN_REQUIRED' as const,
  };
  if (!s3.endpoint) return base;
  return {
    ...base,
    endpoint: s3.endpoint,
    forcePathStyle: true, // MinIO
    credentials: {
      accessKeyId: s3.accessKeyId ?? '',
      secretAccessKey: s3.secretAccessKey ?? '',
    },
  };
}
