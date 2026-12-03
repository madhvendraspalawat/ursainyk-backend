#!/usr/bin/env node
// Deploy-time commands (see docs/RUNBOOK-first-deploy.md):
//
//   node packages/db/dist/cli.js reference [--billing-price-paise N --billing-esm-share-bp N]
//   node packages/db/dist/cli.js admin --email <address> --name "<name>" [--additional]
//
// Reads DATABASE_URL. Prints what it did. There is no password, token or
// link to print: the worker creates the link when it sends the email.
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
    const result = await bootstrapAdmin(db, {
      email,
      name,
      additional: args.includes('--additional'),
    });
    console.log(
      result.created
        ? `admin: created Super Admin ${result.userId}. A set-password email is queued; the worker creates the link and sends it.`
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
