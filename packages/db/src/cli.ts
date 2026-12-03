#!/usr/bin/env node
// Deploy-time commands (see docs/RUNBOOK-first-deploy.md):
//
//   node packages/db/dist/cli.js reference [--billing-price-paise N --billing-esm-share-bp N]
//   node packages/db/dist/cli.js admin --email <address> --name "<name>" [--additional]
//
// Reads DATABASE_URL, and PORTAL_BASE_URL for `admin`. Prints what it did.
// Never prints a password, a token or a link.
import { bootstrapAdmin, bootstrapReference } from './bootstrap';
import { createPrismaClient } from './index';

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const USAGE = `usage:
  cli.js reference [--billing-price-paise N --billing-esm-share-bp N]
  cli.js admin --email <address> --name "<name>" [--additional]`;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'reference' && command !== 'admin') throw new Error(USAGE);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');

  const db = createPrismaClient(process.env.DATABASE_URL);
  try {
    if (command === 'reference') {
      const price = flag(args, 'billing-price-paise');
      const share = flag(args, 'billing-esm-share-bp');
      if ((price === undefined) !== (share === undefined))
        throw new Error('--billing-price-paise and --billing-esm-share-bp go together');
      const result = await bootstrapReference(db, {
        ...(price !== undefined &&
          share !== undefined && {
            billingRates: {
              pricePerActiveHeadPaise: Number(price),
              esmShareBp: Number(share),
            },
          }),
      });
      console.log(
        `reference: ${result.templatesCreated} template(s) created, scoring preset ${result.scoringPresetCreated ? 'created' : 'already present'}, billing rates ${result.billingRates}`,
      );
      if (result.billingRates === 'not-set')
        console.log(
          'reference: billing rates are not set. Billing runs will refuse until they are. Pass --billing-price-paise and --billing-esm-share-bp, or set them through the API.',
        );
      return;
    }

    const email = flag(args, 'email');
    const name = flag(args, 'name');
    if (!email || !name) throw new Error(USAGE);
    const portalBaseUrl = process.env.PORTAL_BASE_URL;
    if (!portalBaseUrl) throw new Error('PORTAL_BASE_URL is required');
    const strict = process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test';
    if (strict && !portalBaseUrl.startsWith('https://'))
      throw new Error('PORTAL_BASE_URL must be https');
    const result = await bootstrapAdmin(db, {
      email,
      name,
      portalBaseUrl,
      additional: args.includes('--additional'),
    });
    console.log(
      result.created
        ? `admin: created Super Admin ${result.userId}. A set-password link is queued for their email; the worker sends it. The link is not shown here.`
        : `admin: a user with that email already exists (${result.userId}); nothing changed.`,
    );
  } finally {
    await db.$disconnect();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
