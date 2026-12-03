// Log lines for the API and the worker (CONTRIBUTING: no PII in logs).
//
// Two things live here so both processes do them the same way:
//
//   redaction   every string that reaches a log is passed through `redact`,
//               so a phone number, an email address or a token inside an
//               error message does not end up in the log store;
//   one shape   one JSON object per line, with the same field names.

const REDACTED = '[redacted]';

/** Object keys whose values are never logged, whatever they contain. */
const SECRET_KEY =
  /^(authorization|password|newpassword|currentpassword|passwordhash|token|accesstoken|refreshtoken|enrollmenttoken|mfaenrollmenttoken|secret|totp|totpsecret|otp|code|authkey|link|cookie)$/i;

const PATTERNS: [RegExp, (match: string, ...groups: string[]) => string][] = [
  // JSON Web Tokens.
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, () => '[token]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, () => 'Bearer [token]'],
  // key=value secrets, as in a URL or a connection string.
  [
    /\b(token|code|otp|password|secret|authkey|key|signature)=([^&\s"'<>]+)/gi,
    (_m, key) => `${key}=${REDACTED}`,
  ],
  // user:password@host in a connection URL.
  [/(\/\/[^/\s:@]+):([^@\s/]+)@/g, (_m, user) => `${user}:${REDACTED}@`],
  [
    /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
    (_m, domain) => `[email@${domain}]`,
  ],
  // Phone numbers: E.164, the provider's 91XXXXXXXXXX form, and a bare
  // Indian mobile number. The last two digits stay, to tell lines apart.
  [/\+\d{10,14}\b/g, (m) => `[phone…${m.slice(-2)}]`],
  [/\b91[6-9]\d{9}\b/g, (m) => `[phone…${m.slice(-2)}]`],
  [/\b[6-9]\d{9}\b/g, (m) => `[phone…${m.slice(-2)}]`],
];

/** Mask phone numbers, email addresses and tokens inside a string. */
export function redact(text: string): string {
  let out = text;
  for (const [pattern, replace] of PATTERNS)
    out = out.replace(pattern, replace as (m: string, ...g: string[]) => string);
  return out;
}

/** `redact` applied through an object or array; secret-named keys are blanked. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redact(value);
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 4) return '[nested]';
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return describeError(value);
  if (Array.isArray(value))
    return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value))
    out[k] = SECRET_KEY.test(k) ? REDACTED : redactValue(v, depth + 1);
  return out;
}

export interface ErrorDescription {
  errorName: string;
  errorMessage?: string;
  errorCode?: string;
  stack?: string;
}

/**
 * What may be logged about a thrown value.
 *
 * A database client error is described by its name and code only: its
 * message quotes the failing query, arguments included, and those arguments
 * are people's data. The stack keeps its frames and loses its first line
 * for the same reason. Any other message is redacted.
 */
export function describeError(e: unknown): ErrorDescription {
  if (!(e instanceof Error))
    return { errorName: typeof e, errorMessage: redact(String(e)).slice(0, 500) };
  const name = e.name || 'Error';
  const code = (e as { code?: unknown }).code;
  const frames = (e.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 20)
    .join('\n');
  const out: ErrorDescription = { errorName: name };
  if (typeof code === 'string' || typeof code === 'number')
    out.errorCode = String(code);
  if (!name.startsWith('PrismaClient'))
    out.errorMessage = redact(e.message).slice(0, 500);
  if (frames) out.stack = frames;
  return out;
}

export type LogLevel = 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

/** The object written for one log line. Exported for the API's logger, which shares the shape. */
export function logRecord(
  service: string,
  level: string,
  message: string,
  fields: LogFields = {},
): Record<string, unknown> {
  return {
    timestamp: new Date().toISOString(),
    level,
    service,
    message: redact(message),
    ...(redactValue(fields) as LogFields),
  };
}

/**
 * A logger for a process without a framework (the worker).
 * `json: true` writes one JSON object per line; otherwise a readable line
 * for a terminal. Redaction applies either way.
 */
export function createLogger(opts: {
  service: string;
  json: boolean;
  write?: (line: string, level: LogLevel) => void;
}): Logger {
  const write =
    opts.write ??
    ((line: string, level: LogLevel) => {
      (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`);
    });
  const emit = (level: LogLevel, message: string, fields?: LogFields) => {
    const record = logRecord(opts.service, level, message, fields);
    if (opts.json) return write(JSON.stringify(record), level);
    const { timestamp: _t, level: _l, service: _s, message: text, ...rest } = record;
    const extras = Object.entries(rest)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
    write(`[${opts.service}] ${level} ${String(text)}${extras ? ` ${extras}` : ''}`, level);
  };
  return {
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}

/** The parts of an error-report event this package touches. Structural, so no SDK dependency. */
export interface ReportEvent {
  message?: string;
  exception?: {
    values?: {
      type?: string;
      value?: string;
      stacktrace?: { frames?: Record<string, unknown>[] };
    }[];
  };
  user?: unknown;
  request?: unknown;
  breadcrumbs?: unknown;
  extra?: unknown;
  server_name?: unknown;
  modules?: unknown;
  contexts?: Record<string, unknown>;
  tags?: Record<string, unknown>;
}

/** Tags an event may carry. Ids and names of things, never values people typed. */
const ALLOWED_TAGS = new Set([
  'service',
  'requestId',
  'userId',
  'method',
  'route',
  'queue',
  'jobName',
  'jobId',
  'errorCode',
]);

/**
 * Last gate before an error report leaves the process (ADR-0020).
 *
 * Removes everything that describes the caller or the machine (user,
 * request, breadcrumbs, extra data, host name, module list, device and OS
 * context) and redacts what is left. A database client error keeps its type
 * and loses its message, which quotes query arguments. Stack frames keep
 * file, function and line, and lose local variables and source lines.
 *
 * Mutates and returns the event, which is what the SDK's hook expects.
 */
export function scrubEvent<T extends object>(input: T): T {
  // Structural on purpose: the SDK's event type changes between versions,
  // and only the fields named in ReportEvent are touched.
  const event = input as ReportEvent;
  delete event.user;
  delete event.request;
  delete event.breadcrumbs;
  delete event.extra;
  delete event.server_name;
  delete event.modules;
  if (event.contexts) {
    const { runtime, trace } = event.contexts;
    event.contexts = {
      ...(runtime !== undefined && { runtime }),
      ...(trace !== undefined && { trace }),
    };
  }
  if (event.message !== undefined) event.message = redact(event.message);
  for (const value of event.exception?.values ?? []) {
    if ((value.type ?? '').startsWith('PrismaClient'))
      value.value = '[database error: message withheld]';
    else if (value.value !== undefined)
      value.value = redact(value.value).slice(0, 500);
    for (const frame of value.stacktrace?.frames ?? []) {
      delete frame.vars;
      delete frame.pre_context;
      delete frame.context_line;
      delete frame.post_context;
    }
  }
  if (event.tags) {
    const tags: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(event.tags))
      if (ALLOWED_TAGS.has(k) && (typeof v === 'string' || typeof v === 'number'))
        tags[k] = typeof v === 'string' ? redact(v) : v;
    event.tags = tags;
  }
  return input;
}

/**
 * Settings that switch off every category of data the error-reporting SDK
 * would otherwise collect by itself. No integration that gathers them is
 * installed either; this is the second lock.
 */
export const NO_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [] as never[],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 0,
};

