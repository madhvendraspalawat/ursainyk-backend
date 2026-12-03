# Runbook: bringing up a new environment

For the first deploy of staging or production. Read [ADR-0017](./adr/0017-runtime-configuration.md) (configuration) and [ADR-0018](./adr/0018-head-office-two-factor.md) (two-factor) first.

The development seed (`pnpm --filter @ursainyk/db seed`) creates accounts with a published password. It refuses to run here, by design. Use the steps below instead.

## Before you start

- Every setting in ADR-0017's table exists in the secret store for the API and the worker. Either process refuses to start otherwise, and says which settings are missing.
- The database user the application will use is **not** the owner of the tables. Migrations run as the owner; the application runs as the restricted role (`scripts/provision-db-role.sql`).
- An SMS provider account (MSG91) with approved templates.
- Email can be sent (SMTP host, user, password, from address).
- Two people who will be the first Super Admins, each with a working mailbox and an authenticator app.

## Images

One `Dockerfile`, three targets:

| Target | Runs as | For |
|---|---|---|
| `api` | application database role | the HTTP API |
| `worker` | application database role | the queue workers |
| `migrate` | database **owner** | one-off tasks: migrations and the bootstrap commands below |

The `api` and `worker` images hold only production dependencies and compiled output, run as a non-root user, and have `NODE_ENV=production` built in. Point the container health check and the load balancer at `/health`. Give the API a stop timeout of at least 30 seconds and the worker more (120 seconds), so each can finish what is in flight on SIGTERM.

With the `migrate` image, the commands in the steps below are run as, for example:

```sh
docker run --rm -e DATABASE_URL=… <migrate-image>                      # step 1
docker run --rm -e DATABASE_URL=… <migrate-image> node dist/cli.js reference
docker run --rm -e DATABASE_URL=… <migrate-image> \
  node dist/cli.js admin --email … --name "…"
```

Inside the image the tools are called directly (`node dist/cli.js …`), not through `pnpm`: with `NODE_ENV=production` pnpm would first try to remove the dev dependencies the image carries. The `pnpm bootstrap:…` forms below are for a checkout.

## Order

1. **Migrate**, as the database owner. A one-off task, never at container start:
   ```sh
   pnpm --filter @ursainyk/db exec prisma migrate deploy
   ```
2. **Reference data** (notification templates, the scoring preset):
   ```sh
   pnpm bootstrap:reference
   ```
   Billing rates are money and are never defaulted. Either pass them here, or set them later through the API (`PUT /config/billing.rates`):
   ```sh
   pnpm bootstrap:reference -- --billing-price-paise 200000 --billing-esm-share-bp 3000
   ```
   Until rates exist, billing runs refuse.
3. **Start the worker.** It sends the emails in the next step.
4. **First Super Admin:**
   ```sh
   pnpm bootstrap:admin -- --email first.admin@example.in --name "First Admin"
   ```
   This creates the account with no password and queues a set-password email. There is no password, token or link to print: the worker creates the link when it sends the email (it needs `PORTAL_BASE_URL`).
5. **Second Super Admin**, straight away:
   ```sh
   pnpm bootstrap:admin -- --email second.admin@example.in --name "Second Admin" --additional
   ```
   Do not skip this. Only a Super Admin can reset another user's lost authenticator, and nobody can reset their own.
6. **Start the API.**
7. Each Super Admin opens their email, sets a password, and enrols their authenticator with the token the portal receives at that step. They can then log in with password and code.
8. From here, Super Admins create every other user through the portal.

All three commands are safe to run again: they create what is missing and change nothing else.

## Checks

- `GET /health` answers `{"status":"ok"}`. Point the load balancer and the container health check here.
- `GET /ready` answers 200. Use it as the deploy smoke test; do not point the load balancer at it.
- A Super Admin can log in with password and code.
- `GET /audit/chain/verify` reports the chain intact.

## If the last Super Admin loses their authenticator

There is no way in through the application: nobody can reset their own two-factor, and a reset needs a Super Admin. This is the reason for step 5.

If it happens anyway, it is an incident, handled by two people together, as the database owner:

1. Record who is doing this, when, and why, in the incident log.
2. Create a new Super Admin with `pnpm bootstrap:admin -- … --additional`. That writes an audit row (`user.bootstrap_admin`) and sends the new person a set-password email.
3. The new Super Admin logs in and resets the locked-out user's two-factor through the application (`POST /identity/users/{id}/totp/reset`), which is audit-logged like any other reset.
4. Do not edit the `Credential` table by hand. It leaves no audit row.
