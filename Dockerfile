# syntax=docker/dockerfile:1
#
# Three images from one build (see docs/RUNBOOK-first-deploy.md):
#
#   api      the HTTP API           docker build --target api .
#   worker   the queue workers      docker build --target worker .
#   migrate  one-off deploy tasks   docker build --target migrate .
#            (prisma migrate deploy, bootstrap:reference, bootstrap:admin)
#
# The api and worker images hold only what they need to run: production
# dependencies and compiled output, as a non-root user, with
# NODE_ENV=production so configuration is validated strictly (ADR-0017).
# Migrations are never run when a container starts: N tasks would race, and
# the application's database role cannot change the schema anyway.

FROM node:22-bookworm-slim AS base
# bookworm (glibc), not alpine: argon2 ships prebuilt glibc binaries.
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /repo

# ── build: everything, including dev dependencies ───────────────────────────
FROM base AS build
# Manifests first, so the dependency layer is reused until the lockfile changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
# The generated Prisma client is not in the repository. `prisma generate`
# needs DATABASE_URL to be set but never connects to it.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build pnpm db:generate
RUN pnpm build
# Self-contained production bundles: the app, its production dependencies,
# and the workspace packages it uses (their compiled `dist` only).
RUN pnpm --filter api deploy --legacy --prod /out/api \
 && pnpm --filter @ursainyk/worker deploy --legacy --prod /out/worker

# ── api ─────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS api
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/api ./
USER node
EXPOSE 3000
# Liveness only (no database): see apps/api/src/health/health.controller.ts.
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Exec form, so node is PID 1 and receives SIGTERM directly.
CMD ["node", "dist/main.js"]

# ── worker ──────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS worker
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/worker ./
USER node
CMD ["node", "dist/main.js"]

# ── migrate: one-off tasks, run as the database OWNER ───────────────────────
# Built from the full workspace because the Prisma CLI is a dev dependency.
# Tools are called directly, not through pnpm: with NODE_ENV=production pnpm
# would first try to prune the dev dependencies this image exists to carry.
#   docker run --rm -e DATABASE_URL=… <image>                           # migrate deploy
#   docker run --rm -e DATABASE_URL=… <image> node dist/cli.js reference
#   docker run --rm -e DATABASE_URL=… -e PORTAL_BASE_URL=… <image> \
#     node dist/cli.js admin --email … --name "…"
FROM build AS migrate
ENV NODE_ENV=production
WORKDIR /repo/packages/db
CMD ["./node_modules/.bin/prisma", "migrate", "deploy"]
