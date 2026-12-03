# ADR-0019: Redacted JSON logs, request ids, one error filter, and invite tokens created at send time

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Before this, the API logged through Nest's default console logger and the worker through `console.log`. There was no request id, no access log, and nothing stopped a phone number, an email address or a token inside an error message from reaching the log store. CONTRIBUTING says no personal data in logs; nothing enforced it.

Errors were handled by accident of call order. A validation failure was a 400 only because one filter happened to be registered. A duplicate (`P2002`) or a missing row (`P2025`) from the database was a 500 with Nest's default body.

The set-password link, token included, was written into the outbox row and copied into the Redis job. Failed jobs are kept (`removeOnFail: false`), so a live credential could sit in Redis indefinitely. The worker also logged the first 80 characters of a message body when a channel was not configured.

## Decision

**Logs.** One JSON object per line from both processes, same field names (`timestamp`, `level`, `service`, `message`, then fields). A shared package, `@ursainyk/log`, holds the redaction both use:

- Strings: phone numbers, email addresses (the domain is kept), JWTs, bearer headers, `key=value` secrets and passwords in connection URLs are masked.
- Objects: the same, recursively, and keys named like a secret (`password`, `token`, `link`, `code`, ...) are blanked whatever they hold.
- Database client errors are logged by name and code only. Their message quotes the failing query with its arguments, which are people's data.

The API uses a subclass of Nest's `ConsoleLogger` in JSON mode, in strict mode only; development keeps the readable console output. The worker uses `createLogger` and no longer calls `console.*`, except for the single plain-text line that names missing settings at start-up.

**Request id.** The first middleware accepts a well-formed `X-Request-Id` (8 to 64 characters of `A-Z a-z 0-9 . _ -`) or generates a UUID, echoes it on the response, and keeps it in async context so every log line of the request carries it, together with the user id once authenticated.

**Access log.** One line per finished request: method, route **pattern** (`/identity/users/:id`), status, duration. Never the URL, the query string or a body. `/health` 200s are not logged.

**One exception filter**, registered in `configureApp`:

| Thrown | Response |
|---|---|
| HTTP error (including 429 with its headers) | passed through unchanged |
| zod validation error | 400 with issues (schema only, never values) |
| database duplicate (`P2002`) | 409 `already exists`, without naming the field |
| database missing row (`P2025`) | 404 |
| anything else | 500 `internal error` with the request id; cause logged, never returned |

The 409 does not name the column because which field collided can reveal that another person's email or phone exists. For the same reason the public sign-in endpoint handles its own registration race and keeps answering 202.

**Worker failures are visible.** Each BullMQ worker has `failed` and `error` listeners that log the job's identity (never its payload). An unhandled rejection or uncaught exception is logged and the process exits, to be restarted clean.

**Invite tokens are created at send time.** The `user.invited` event carries the user id and nothing else. The worker creates the token when it sends the email, so the token exists only in the email and, hashed, in `PasswordSetToken`. Creating one retires the user's earlier unused tokens: only the newest link works, and a retried job never leaves two live links.

## Consequences

- The worker now requires `PORTAL_BASE_URL` in strict mode (https), in addition to the settings in ADR-0017. `bootstrap:admin` no longer needs it.
- The 48 hours of a link start when the email is sent, not when the account was created.
- A second reset or invite for a user invalidates the link from the first.
- Clients that treated a duplicate as a 500 now get a 409. The response is additive otherwise; `requestId` is a new field on 500 bodies.
- Redaction is pattern-based. It errs towards masking: a 10-digit number starting 6 to 9 is treated as a phone number.
- The log shape is a contract for whatever ships logs later (CloudWatch, Sentry breadcrumbs); change field names deliberately.

## Not done here

Log shipping, metrics and tracing. Error reporting to Sentry is the next change and uses the same redaction.
