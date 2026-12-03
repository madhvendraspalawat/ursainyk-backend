import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { EnvError, loadApiEnv } from '@ursainyk/env';
import { AppModule } from '../src/app.module';
import { DevConsoleOtpSender } from '../src/modules/identity/otp.sender';

/**
 * ADR-0017: production posture. The rules themselves are pinned as unit
 * tests in @ursainyk/env; this suite checks they are actually wired into the
 * application, the development OTP sender and the seed.
 */
describe('runtime configuration (e2e)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it('the application does not start in production without its settings', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.JWT_ACCESS_SECRET;
    delete process.env.MSG91_AUTH_KEY;
    const boot = Test.createTestingModule({ imports: [AppModule] }).compile();
    await expect(boot).rejects.toBeInstanceOf(EnvError);
    await expect(boot).rejects.toThrow(/JWT_ACCESS_SECRET is required/);
    await expect(boot).rejects.toThrow(/MSG91_AUTH_KEY is required/);
  });

  it('nor with NODE_ENV unset: strict is the default', async () => {
    delete process.env.NODE_ENV;
    delete process.env.JWT_ACCESS_SECRET;
    await expect(
      Test.createTestingModule({ imports: [AppModule] }).compile(),
    ).rejects.toThrow(/api: invalid configuration/);
  });

  it('the development OTP sender refuses to write a code to the log in production', async () => {
    const strict = { ...loadApiEnv({ NODE_ENV: 'test' }), strict: true };
    await expect(
      new DevConsoleOtpSender(strict).send('+911234500000', '123456'),
    ).rejects.toThrow(/must not run outside development/);
    // ...and still works for a developer.
    await expect(
      new DevConsoleOtpSender(loadApiEnv({ NODE_ENV: 'test' })).send(
        '+911234500000',
        '123456',
      ),
    ).resolves.toBeUndefined();
  });

  describe('the development seed', () => {
    const dbPkg = join(__dirname, '..', '..', '..', 'packages', 'db');
    const seed = (env: Record<string, string>) =>
      execFileSync('npx', ['tsx', 'prisma/seed.ts'], {
        cwd: dbPkg,
        env: { PATH: process.env.PATH ?? '', ...env },
        stdio: 'pipe',
      });
    const stderrOf = (fn: () => unknown): string => {
      try {
        fn();
      } catch (e) {
        return String((e as { stderr?: Buffer }).stderr ?? e);
      }
      return '';
    };

    it('refuses to run in production, or with NODE_ENV unset', () => {
      const url = process.env.E2E_DATABASE_URL!;
      expect(
        stderrOf(() => seed({ NODE_ENV: 'production', DATABASE_URL: url })),
      ).toMatch(/seed refused: NODE_ENV must be development or test/);
      expect(stderrOf(() => seed({ DATABASE_URL: url }))).toMatch(
        /seed refused: NODE_ENV must be development or test/,
      );
    });

    it('refuses a database that is not local or on a private network', () => {
      expect(
        stderrOf(() =>
          seed({
            NODE_ENV: 'development',
            DATABASE_URL:
              'postgresql://app:pw@prod-db.cluster.ap-south-1.rds.amazonaws.com:5432/ursainyk',
          }),
        ),
      ).toMatch(/does not point at a local or private-network database/);
    });
  });
});
