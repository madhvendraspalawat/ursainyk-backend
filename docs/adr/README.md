# Architecture Decision Records

One file per decision, numbered, never edited after acceptance — supersede with a new ADR.

- [ADR-0001](./0001-two-repos-openapi-contract.md) — Two repositories joined by an OpenAPI contract
- [ADR-0002](./0002-modular-monolith.md) — Modular monolith in NestJS, not microservices
- [ADR-0003](./0003-prisma7-backend-owns-schema.md) — Prisma 7 with the backend as the single schema owner
- [ADR-0004](./0004-in-house-auth.md) — In-house authentication in Nest
- [ADR-0005](./0005-money-and-ledger.md) — Money is integer paise; billing derives from an append-only ledger
- [ADR-0006](./0006-audit-including-masked-reads.md) — Append-only audit log including reads of masked employer identity
- [ADR-0007](./0007-territory-scoping-rls.md) — Territory/owner scoping enforced twice: query scoping + Postgres RLS
- [ADR-0008](./0008-vision-llm-parser.md) — Résumé parser: vision-LLM API behind an interface at launch
- [ADR-0009](./0009-mobile-two-variants.md) — One Expo codebase, two app variants (candidate / centre)
- [ADR-0010](./0010-transactional-outbox.md) — Transactional outbox for notifications and domain events
- [ADR-0011](./0011-product-name-ursainyk.md) — Product name is Ursainyk
- [ADR-0012](./0012-audit-chain-and-decision-capture.md) — Hash-chained audit, two-tier visibility, decision capture for AI training
- [ADR-0013](./0013-billing-line-uniqueness.md) — One ledger line per placement, period and kind; billing runs are additive
- [ADR-0014](./0014-placement-uniqueness.md) — One placement per candidate and requirement; creating one is create-or-get
- [ADR-0015](./0015-verification-corrections.md) — Verification facts are corrected by superseding facts; upward corrections need approval
- [ADR-0016](./0016-reversals-and-billing-cycles.md) — Billed lines are undone by reversal lines; months are billed in cycles; projections are net
- [ADR-0017](./0017-runtime-configuration.md) — Configuration validated once at boot; strict (production) rules unless NODE_ENV is development or test
- [ADR-0018](./0018-head-office-two-factor.md) — Two-factor for head-office roles: enrolment by emailed token, replacement needs the current code, Super Admin reset, lockout (supersedes the two-factor part of ADR-0004)
- [ADR-0019](./0019-logs-request-ids-errors.md) — Redacted JSON logs, request ids, one error filter; invite tokens are created when the email is sent
- [ADR-0020](./0020-error-reporting.md) — Error reporting through Sentry: off without a DSN, no default integrations, scrubbed events only
