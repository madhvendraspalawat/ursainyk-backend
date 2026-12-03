import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { bootstrapAdmin, bootstrapReference } from '@ursainyk/db';
import { createApp, db, RUN, teardown } from './helpers';
import { codeFor } from './seed-users';

const PORTAL = 'http://portal.e2e.local';

/**
 * Bringing up a real environment (docs/RUNBOOK-first-deploy.md): the dev
 * seed cannot run in production, so reference data and the first Super
 * Admins come from these routines. The admin's whole way in is checked end
 * to end, with two-factor enforced as production has it.
 */
describe('production bootstrap (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;

  beforeAll(async () => {
    app = await createApp({ env: { adminMfaEnforce: true } });
    http = app.getHttpServer();
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('reference data', () => {
    it('creates what is missing, changes nothing on a second run, and never overwrites an edit', async () => {
      // The seed already ran it once.
      expect(await bootstrapReference(db())).toEqual({
        templatesCreated: 0,
        scoringPresetCreated: false,
        billingRates: 'kept',
      });

      // Someone edits a template, and one goes missing.
      const edited = await db().notificationTemplate.findFirstOrThrow({
        where: { key: 'placement.joined', channel: 'SMS', locale: 'en' },
      });
      await db().notificationTemplate.update({
        where: { id: edited.id },
        data: { body: 'Edited copy {{name}}' },
      });
      await db().notificationTemplate.deleteMany({
        where: { key: 'candidate.rejected' },
      });

      const result = await bootstrapReference(db());
      expect(result.templatesCreated).toBe(1);
      expect(
        (
          await db().notificationTemplate.findUniqueOrThrow({
            where: { id: edited.id },
          })
        ).body,
      ).toBe('Edited copy {{name}}');
      expect(
        await db().notificationTemplate.count({
          where: { key: 'candidate.rejected' },
        }),
      ).toBe(1);
    });

    it('never invents billing rates, and never replaces existing ones', async () => {
      const original = await db().systemConfig.findUniqueOrThrow({
        where: { key: 'billing.rates' },
      });
      try {
        // Already set: rates passed in are ignored.
        expect(
          (
            await bootstrapReference(db(), {
              billingRates: { pricePerActiveHeadPaise: 1, esmShareBp: 1 },
            })
          ).billingRates,
        ).toBe('kept');
        expect(
          (
            await db().systemConfig.findUniqueOrThrow({
              where: { key: 'billing.rates' },
            })
          ).value,
        ).toEqual(original.value);

        // Not set and none given: left unset, and it says so.
        await db().systemConfig.delete({ where: { key: 'billing.rates' } });
        expect((await bootstrapReference(db())).billingRates).toBe('not-set');
        expect(
          await db().systemConfig.findUnique({
            where: { key: 'billing.rates' },
          }),
        ).toBeNull();

        // Not set and given: written, after a sanity check.
        await expect(
          bootstrapReference(db(), {
            billingRates: {
              pricePerActiveHeadPaise: 200000,
              esmShareBp: 10001,
            },
          }),
        ).rejects.toThrow(/basis points/);
        await expect(
          bootstrapReference(db(), {
            billingRates: { pricePerActiveHeadPaise: 1999.5, esmShareBp: 3000 },
          }),
        ).rejects.toThrow(/whole number of paise/);
        expect(
          (
            await bootstrapReference(db(), {
              billingRates: {
                pricePerActiveHeadPaise: 250000,
                esmShareBp: 2500,
              },
            })
          ).billingRates,
        ).toBe('created');
      } finally {
        await db().systemConfig.upsert({
          where: { key: 'billing.rates' },
          update: { value: original.value as object },
          create: { key: 'billing.rates', value: original.value as object },
        });
      }
    });
  });

  describe('first Super Admin', () => {
    const email = `first-admin-${RUN}@e2e.local`;

    it('refuses when a Super Admin already exists, unless asked for another', async () => {
      // The seed created one.
      await expect(
        bootstrapAdmin(db(), {
          email,
          name: 'First Admin',
          portalBaseUrl: PORTAL,
        }),
      ).rejects.toThrow(/a Super Admin already exists/);
      expect(await db().user.findUnique({ where: { email } })).toBeNull();
    });

    it('creates the account with no password; the only way in is the emailed link, then enrolment, then a code', async () => {
      const result = await bootstrapAdmin(db(), {
        email: `  ${email.toUpperCase()}  `, // tidied
        name: 'First Admin',
        portalBaseUrl: `${PORTAL}/`,
        additional: true,
      });
      expect(result.created).toBe(true);

      const user = await db().user.findUniqueOrThrow({
        where: { email },
        include: { credential: true, roles: true },
      });
      expect(user.id).toBe(result.userId);
      expect(user.roles.map((r) => r.role)).toEqual(['SUPER_ADMIN']);
      expect(user.credential?.passwordHash).toBeNull();
      const audit = await db().auditLog.findFirstOrThrow({
        where: { action: 'user.bootstrap_admin', entityId: user.id },
      });
      expect([audit.actorType, audit.visibility]).toEqual(['service', 'SUPER']);

      // No password exists, so nothing typed can log in.
      await request(http)
        .post('/auth/login')
        .send({ email, password: 'anything-at-all-1' })
        .expect(401);

      const outbox = await db().outbox.findFirstOrThrow({
        where: {
          eventType: 'user.invited',
          payload: { path: ['userId'], equals: user.id },
        },
      });
      const link = (outbox.payload as { link: string }).link;
      expect(link.startsWith(`${PORTAL}/set-password?token=`)).toBe(true);
      const password = `first-admin-pw-${RUN}`;
      const set = await request(http)
        .post('/auth/password/set')
        .send({ token: link.split('token=')[1], newPassword: password })
        .expect(200);
      const enrollmentToken = (set.body as { mfaEnrollmentToken: string })
        .mfaEnrollmentToken;
      expect(typeof enrollmentToken).toBe('string');

      const refused = await request(http)
        .post('/auth/login')
        .send({ email, password })
        .expect(401);
      expect(refused.body).toMatchObject({ code: 'MFA_ENROLLMENT_REQUIRED' });

      const start = await request(http)
        .post('/auth/totp/enrollment/start')
        .send({ enrollmentToken })
        .expect(200);
      const secret = (start.body as { secret: string }).secret;
      await request(http)
        .post('/auth/totp/enrollment/complete')
        .send({ enrollmentToken, code: codeFor(secret) })
        .expect(204);

      const login = await request(http)
        .post('/auth/login')
        .send({ email, password, totp: codeFor(secret) })
        .expect(200);
      const me = await request(http)
        .get('/auth/me')
        .set(
          'authorization',
          `Bearer ${(login.body as { accessToken: string }).accessToken}`,
        )
        .expect(200);
      expect((me.body as { roles: string[] }).roles).toEqual(['SUPER_ADMIN']);
    });

    it('running it again for the same email changes nothing', async () => {
      const before = await db().user.count();
      const again = await bootstrapAdmin(db(), {
        email,
        name: 'Someone Else',
        portalBaseUrl: PORTAL,
        additional: true,
      });
      expect(again.created).toBe(false);
      expect(await db().user.count()).toBe(before);
      expect(
        (await db().user.findUniqueOrThrow({ where: { email } })).name,
      ).toBe('First Admin');
    });

    it('refuses if the invite email could never be sent', async () => {
      const template = await db().notificationTemplate.findFirstOrThrow({
        where: { key: 'user.invited', channel: 'EMAIL' },
      });
      await db().notificationTemplate.update({
        where: { id: template.id },
        data: { active: false },
      });
      try {
        await expect(
          bootstrapAdmin(db(), {
            email: `no-template-${RUN}@e2e.local`,
            name: 'No Template',
            portalBaseUrl: PORTAL,
            additional: true,
          }),
        ).rejects.toThrow(/invite email template is missing/);
      } finally {
        await db().notificationTemplate.update({
          where: { id: template.id },
          data: { active: true },
        });
      }
    });
  });

  describe('the command line', () => {
    const cli = join(
      __dirname,
      '..',
      '..',
      '..',
      'packages',
      'db',
      'dist',
      'cli.js',
    );
    const run = (args: string[], env: Record<string, string>) => {
      try {
        const stdout = execFileSync('node', [cli, ...args], {
          env: { PATH: process.env.PATH ?? '', ...env },
          stdio: 'pipe',
        }).toString();
        return { code: 0, out: stdout };
      } catch (e) {
        const err = e as { status: number; stderr: Buffer; stdout: Buffer };
        return {
          code: err.status,
          out: err.stdout.toString() + err.stderr.toString(),
        };
      }
    };
    const url = () => process.env.E2E_DATABASE_URL!;

    it('reference: runs, reports, exits 0', () => {
      const res = run(['reference'], { DATABASE_URL: url() });
      expect(res.code).toBe(0);
      expect(res.out).toMatch(/reference: \d+ template\(s\) created/);
    });

    it('admin: needs its arguments and settings, and never prints a link or a token', () => {
      expect(run(['admin'], { DATABASE_URL: url() }).code).toBe(1);
      expect(
        run(['admin', '--email', 'a@b.in', '--name', 'A'], {
          DATABASE_URL: url(),
        }).out,
      ).toMatch(/PORTAL_BASE_URL is required/);
      // Outside development the portal must be https.
      expect(
        run(['admin', '--email', 'a@b.in', '--name', 'A'], {
          DATABASE_URL: url(),
          PORTAL_BASE_URL: 'http://portal.example.in',
        }).out,
      ).toMatch(/must be https/);

      const email = `cli-admin-${RUN}@e2e.local`;
      const res = run(
        ['admin', '--email', email, '--name', 'CLI Admin', '--additional'],
        { DATABASE_URL: url(), PORTAL_BASE_URL: 'https://portal.example.in' },
      );
      expect(res.code).toBe(0);
      expect(res.out).toMatch(/created Super Admin/);
      // It may say that a link was queued; it must not contain one.
      expect(res.out).not.toMatch(/token=|https?:\/\//);
      expect(run(['nonsense'], { DATABASE_URL: url() }).code).toBe(1);
    });
  });
});
