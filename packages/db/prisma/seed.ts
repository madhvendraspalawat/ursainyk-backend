// Seed: synthetic data only — never real candidate PII (CONTRIBUTING).
// One dev user per role, one territory, one centre, one contractor org.
// Passwords: dev-only, printed below. Idempotent via upserts.
import 'dotenv/config';
import argon2 from 'argon2';
import { bootstrapReference, createPrismaClient, Role, UserKind } from '../src';

const DEV_PASSWORD = 'dev-password-1';

const PORTAL_USERS: Array<{ email: string; name: string; role: Role }> = [
  { email: 'esm@dev.local', name: 'Dev ESM Centre', role: Role.ESM_CENTRE },
  { email: 'contractor@dev.local', name: 'Dev Contractor', role: Role.CONTRACTOR },
  { email: 'reviewer@dev.local', name: 'Dev Reviewer', role: Role.REVIEWER },
  { email: 'ops@dev.local', name: 'Dev Ops', role: Role.OPS },
  { email: 'finance@dev.local', name: 'Dev Finance', role: Role.FINANCE },
  { email: 'esm-manager@dev.local', name: 'Dev ESM Manager', role: Role.ESM_MANAGER },
  { email: 'sales@dev.local', name: 'Dev Sales BD', role: Role.SALES_BD },
  { email: 'root@dev.local', name: 'Dev Super Admin', role: Role.SUPER_ADMIN },
];

/**
 * This seed creates a Super Admin with a published password. It must never
 * run against a real environment. Two independent refusals (ADR-0017):
 *  - the posture: only NODE_ENV=development or test may seed;
 *  - the target: only a database on this machine or a private network.
 */
function assertSafeToSeed(): void {
  const mode = process.env.NODE_ENV;
  if (mode !== 'development' && mode !== 'test')
    throw new Error(
      'seed refused: NODE_ENV must be development or test (this seed creates accounts with a known password)',
    );
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('seed refused: DATABASE_URL is not set');
  const host = new URL(url).hostname;
  const local =
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    !host.includes('.') || // a docker-compose service name
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (!local)
    throw new Error(
      'seed refused: DATABASE_URL does not point at a local or private-network database',
    );
}

async function main() {
  assertSafeToSeed();
  const db = createPrismaClient();
  const passwordHash = await argon2.hash(DEV_PASSWORD, { type: argon2.argon2id });

  const territory = await db.territory.upsert({
    where: { code: 'BLR-01' },
    update: {},
    create: { code: 'BLR-01', name: 'Bengaluru North (synthetic)' },
  });

  const centre = await db.esmCentre.upsert({
    where: { code: 'CENTRE-01' },
    update: {},
    create: {
      code: 'CENTRE-01',
      name: 'Dev Fulfilment Centre (synthetic)',
      territories: { create: [{ territoryId: territory.id }] },
    },
  });

  const orgName = 'Dev Contractor Org (synthetic)';
  const org =
    (await db.contractorOrg.findFirst({ where: { name: orgName } })) ??
    (await db.contractorOrg.create({ data: { name: orgName } }));

  // Candidate: OTP-only, no password.
  await db.user.upsert({
    where: { phone: '+911234500000' },
    update: {},
    create: {
      kind: UserKind.CANDIDATE,
      phone: '+911234500000',
      name: 'Dev Candidate (synthetic)',
      credential: { create: {} },
      roles: { create: [{ role: Role.CANDIDATE }] },
    },
  });

  for (const u of PORTAL_USERS) {
    const user = await db.user.upsert({
      where: { email: u.email },
      update: {},
      create: {
        kind: UserKind.PORTAL,
        email: u.email,
        name: u.name,
        credential: { create: { passwordHash } },
        roles: { create: [{ role: u.role }] },
      },
    });
    if (u.role === Role.ESM_CENTRE) {
      await db.centreMembership.upsert({
        where: { userId_centreId: { userId: user.id, centreId: centre.id } },
        update: {},
        create: { userId: user.id, centreId: centre.id },
      });
    }
    if (u.role === Role.CONTRACTOR) {
      await db.contractorMembership.upsert({
        where: { userId_orgId: { userId: user.id, orgId: org.id } },
        update: {},
        create: { userId: user.id, orgId: org.id },
      });
    }
  }

  // Domain config (synthetic)
  await db.employerIdentity.upsert({
    where: { orgId: org.id },
    update: {},
    create: {
      orgId: org.id,
      companyName: 'Synthetic Facility Services Pvt Ltd',
      contactName: 'Dev Contact',
      contactPhone: '+911234599999',
    },
  });
  // Reference data: the same routine production uses (see src/bootstrap.ts),
  // plus synthetic billing rates. Real rates are a business decision and are
  // never defaulted in production: ₹2000/month per active head, centre share 30%.
  await bootstrapReference(db, {
    billingRates: { pricePerActiveHeadPaise: 200000, esmShareBp: 3000 },
  });

  console.log(`Seeded: 1 candidate (+911234500000), ${PORTAL_USERS.length} portal users (password: ${DEV_PASSWORD})`);
  await db.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
