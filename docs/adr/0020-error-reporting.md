# ADR-0020: Error reporting through Sentry, as a narrow pipe that is off by default

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

ADR-0019 gives every unexpected error a log line with a request id. Somebody still has to be told that it happened. The owner's decision (2026-12-03): wire Sentry into the API and the worker now, with personal-data scrubbing, inactive until a key is configured.

The Sentry Node SDK (v11) does a great deal by default: it patches `http`, `fetch`, `console` and Express, installs global error handlers, hooks module loading, and collects user info, cookies, headers, query strings, request and response bodies and stack-frame variables. Beside candidates' personal data and a money ledger, none of that is acceptable as a default, and instrumentation that rewrites modules at load time can change how the application behaves.

## Decision

- **Off unless `SENTRY_DSN` is set**, in every environment. Without it the SDK is never initialised: no hooks, no handlers, no network.
- **`initWithoutDefaultIntegrations`**, with two integrations added by hand: linked errors (so a `cause` is visible) and de-duplication.
- **No runtime module hooks, no OpenTelemetry set-up, no tracing, no breadcrumbs.**
- **Every data-collection category is switched off explicitly** (`dataCollection`), although no integration that would gather them is installed. Two locks.
- **The application chooses what is reported:**
  - API: only what the exception filter answers with a 500. A 4xx is the caller's mistake.
  - Worker: a job that has used its last attempt; an unhandled rejection or uncaught exception, flushed for up to two seconds before the process exits.
- **`scrubEvent` (in `@ursainyk/log`) is the last gate.** It removes user, request, breadcrumbs, extra data, host name, module list and device context; redacts messages with the same rules as the logs; withholds a database client message entirely; strips local variables and source lines from frames; and keeps only an allow-list of tags (`service`, `requestId`, `userId`, `method`, `route`, `queue`, `jobName`, `jobId`).
- The request id is a tag, so a report leads straight to the log lines of that request.

Settings: `SENTRY_DSN` (https), `SENTRY_ENVIRONMENT` (defaults to `production` in strict mode), `SENTRY_RELEASE`.

## Consequences

- A report shows what failed and where (type, redacted message, stack, route pattern, request id), not who or with what data. Diagnosis continues in the logs.
- No performance monitoring. If wanted later, it is a separate decision, because it means accepting the instrumentation rejected here.
- `userId` is an internal identifier, not a name, phone or email. It is sent as a tag so repeated failures for one account are visible.
- Upgrading the SDK needs a look at its default integrations and data-collection categories: new ones appear between major versions, and `NO_DATA_COLLECTION` must keep naming all of them.
- Sentry becomes a data processor for error metadata. Region and retention are for the owner to choose when creating the project.
