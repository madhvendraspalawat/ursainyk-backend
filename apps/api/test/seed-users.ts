import { authenticator } from 'otplib';
import { db, RUN } from './helpers';

type PortalRole =
  | 'ESM_CENTRE'
  | 'CONTRACTOR'
  | 'REVIEWER'
  | 'OPS'
  | 'FINANCE'
  | 'ESM_MANAGER'
  | 'SALES_BD'
  | 'SUPER_ADMIN';

let counter = 0;

/**
 * A portal user of this suite's own, written straight to the database, with
 * the development password (the seed user's hash is reused, so `login`
 * works). Suites that change a user's two-factor or lock state must use
 * their own users: the seed users are shared by every suite. Synthetic data
 * only.
 *
 * `enrolled: true` gives the user a verified authenticator; `secret` is then
 * returned so the test can generate codes.
 */
export async function seedUser(opts: {
  roles: PortalRole[];
  enrolled?: boolean;
  centreId?: string;
}): Promise<{ id: string; email: string; secret: string | null }> {
  const n = String(++counter).padStart(3, '0');
  const email = `u-${RUN}-${n}@e2e.local`;
  const template = await db().credential.findFirstOrThrow({
    where: { user: { email: 'esm@dev.local' } },
  });
  const secret = opts.enrolled ? authenticator.generateSecret() : null;
  const user = await db().user.create({
    data: {
      kind: 'PORTAL',
      email,
      name: `E2E User ${n}`,
      credential: {
        create: {
          passwordHash: template.passwordHash,
          ...(secret && { totpSecret: secret, totpVerifiedAt: new Date() }),
        },
      },
      roles: { create: opts.roles.map((role) => ({ role })) },
      ...(opts.centreId && {
        centreMemberships: { create: [{ centreId: opts.centreId }] },
      }),
    },
  });
  return { id: user.id, email, secret };
}

/** The current authenticator code for a secret. */
export const codeFor = (secret: string) => authenticator.generate(secret);

/** A six-digit code that is certainly not the current one. */
export function wrongCodeFor(secret: string): string {
  const right = authenticator.generate(secret);
  return right === '000000' ? '000001' : '000000';
}
