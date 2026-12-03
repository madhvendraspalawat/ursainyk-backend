# ADR-0017: Runtime configuration and production posture

**Status:** accepted · **Date:** 2026-12-03

## Context

Settings were read from `process.env` wherever they were needed, each with a development fallback. In production that turns a missing setting into a silent wrong one: a JWT secret of `change-me`, a database on `localhost`, MinIO credentials for S3, sign-in codes written to the log because no SMS provider was configured, a résumé parser quietly replaced by a stub. The development seed, which creates a Super Admin with a published password, would run against any database.

## Decision

**One validated configuration, read once at boot.** `@ursainyk/env` exports `loadApiEnv` and `loadWorkerEnv`. Each takes the environment, checks it, and returns a typed value or throws an `EnvError` listing every problem. The API validates in `main.ts` before the application is built and provides the result through Nest DI as `APP_ENV`; the worker validates at the top of `main()`. Application code injects the value instead of reading `process.env`.

It is provided by a factory, not a module-level constant, so the environment is read when the application is created. Tests set variables, or override the provider, first.

**Two postures. Strict is the default.**

- *Strict* applies unless `NODE_ENV` is `development` or `test`. That includes `production`, any other value, and unset: an image built or started with nothing set fails closed.
- *Dev* supplies local defaults matching `docker-compose.yml`, so `pnpm dev` and the test suites need no setup.

**In strict mode the process refuses to start unless:**

| | API | Worker |
|---|---|---|
| Database URL | required | required |
| Redis URL | | required |
| JWT access secret | at least 32 characters, not a placeholder | |
| Document bucket and region | required | required |
| Portal URL | required, https | |
| Web origins allowed (CORS) | required, exact https origins | |
| SMS provider (MSG91) | key and OTP template required | key and notification template required |
| Email | | host, from address, user and password required |
| Security alert address | | required |
| Résumé parser key | | required |

and it refuses to start if any of these is set:

- development switches: `THROTTLE_DISABLED`, `SMTP_DISABLED`;
- `ADMIN_MFA_ENFORCE=0` (two-factor enforcement is always on in strict mode);
- `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`.

**Errors name variables, never values.** The message is safe to print and to ship to a log.

**Document storage uses the task role.** In strict mode the S3 client is given a region and nothing else, so the AWS SDK resolves credentials itself. A custom endpoint or static keys are treated as a misconfiguration, not a convenience. The bucket is provisioned by infrastructure; the API creates it only in development. Checksums are computed only where an operation requires them, because the SDK's newer default adds checksum parameters to presigned upload URLs that a browser upload does not satisfy.

**No sign-in code in a production log.** The development OTP sender, which logs the code, can only be selected when no SMS provider is configured, and strict mode refuses to start without one. The sender also refuses to send in strict mode, as a second guard.

**The development seed cannot run against a real environment.** It refuses unless `NODE_ENV` is `development` or `test`, and separately refuses a database host that is not local or on a private network.

**The HTTP edge is configured in one place, `configureApp`,** called by `main.ts` and by the e2e helper, so what runs in production is what is tested.

- *Client address.* The API trusts exactly `TRUST_PROXY_HOPS` proxies (1 in strict mode, 0 in dev) and takes the address they appended. Never a blanket trust: that would let a client choose its own address and dodge every per-address limit.
- *CORS.* Browsers on the origins in `CORS_ALLOWED_ORIGINS` may call the API; exact matches, no credentials (auth is a bearer header). Requests with no `Origin`, such as the mobile app, are unaffected.
- *Headers.* A deny-all content policy, no framing, no sniffing, `Cache-Control: no-store` because responses carry personal data, and HSTS in strict mode.
- *Health.* `GET /health` does no I/O and is what a load balancer and container check should use; if it depended on the database, one database blip would get every task replaced. `GET /ready` asks the database through its own single-connection pool with timeouts, for deploy smoke tests and monitoring. Both are public, exempt from rate limiting, detail-free, and outside the OpenAPI contract.
- *Shutdown.* On SIGTERM the API stops accepting, lets in-flight requests finish, then releases the database. The disconnect is an application-shutdown hook, not a module-destroy hook, because Nest runs destroy hooks before it closes the HTTP server. Keep-alive is held longer than the load balancer's idle timeout. The worker shuts down once, within a deadline, and a failed outbox poll is logged and retried rather than crashing it.

**Sign-in codes are limited in the database, not in the rate limiter.** A code costs money and reaches a real phone. Per phone: 5 an hour and 10 a day. In total: `OTP_HOURLY_CEILING` an hour across all numbers. Destinations: only the country codes in `OTP_ALLOWED_PREFIXES` (strict default `+91`). They are counted in an `OtpSend` row at the moment a code is about to be sent, under a per-phone lock, so the limits are exact across servers and survive a deploy, and a request swallowed by the 60-second resend wait is not counted. A refused request creates no account. A number that will never be sent a code is counted and refused exactly like one that will, so the limit does not reveal which numbers have accounts. The per-address rate limiter stays as a separate, coarser control.

## Consequences

- A deploy with a missing or weak setting fails at start, loudly, instead of running wrongly. Every setting in the table must exist in the secret store before the first deploy.
- Staging is as strict as production, since strictness does not depend on the name of the environment.
- A developer needs `NODE_ENV=development` (it is in `.env.example`). Without it the API and worker refuse to start locally too. That is the cost of failing closed.
- The API cannot start in production without an SMS provider account and approved templates.
- Production needs its own way to create the first Super Admin and the reference data the seed creates today (notification templates, scoring preset, billing rates). That is separate work.
- The document bucket needs its own CORS rule for browser uploads through presigned URLs. That is infrastructure, not this API's CORS setting.
- Presigned URLs signed with task-role credentials stop working when those credentials rotate, which can be sooner than the URL's stated lifetime.
- `JWT_REFRESH_SECRET` is removed from the documented settings: refresh tokens are random values stored hashed, and nothing ever read it.
- Rate-limit counters other than the sign-in code limits are still per server and in memory. With more than one task a client gets the per-address allowance once per task. Sharing them needs Redis in the API, which is deferred.
- The sign-in code ceiling protects the bill, not availability: when it is reached, nobody can request a code until the hour moves on. It is logged as an error so it can be alerted on.

