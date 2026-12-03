import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { authenticator } from 'otplib';
import * as argon2 from 'argon2';
import type { TokenPair } from '@ursainyk/contracts';
import type { Role } from '@ursainyk/rbac';
import { AuditService } from '../audit/audit.service';
import { APP_ENV, type ApiEnv } from '../../env/env.module';
import { PrismaService } from '../../prisma/prisma.service';
import { isHeadOffice } from './head-office';
import { OtpSender } from './otp.sender';
import { TokenService } from './token.service';
import type { AuthUser } from './auth-user';

/** How long a locked account stays locked, and the window failures are counted in. */
const LOGIN_LOCK_MS = 15 * 60 * 1000;
/**
 * Wrong passwords before the account locks. Deliberately high: anyone can
 * type a wrong password for a known email, so a low ceiling would hand them
 * a way to keep the owner locked out. Per-address rate limiting is the
 * everyday brake; this is the backstop, and reaching it raises an audit alert.
 */
const PASSWORD_FAILURE_CEILING = 20;
/**
 * Wrong authenticator codes before the account locks. Low, because only
 * someone who already has the right password can produce one.
 */
const TOTP_FAILURE_CEILING = 5;
const ENROLL_TOKEN_TTL_MS = 30 * 60 * 1000;

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_LOCK_MS = 15 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
/** Sign-in codes one phone number may be sent (owner decision, 2026-12-03). */
const OTP_PER_HOUR = 5;
const OTP_PER_DAY = 10;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** 429 for a phone that has had its share of sign-in codes; carries when to retry. */
export class OtpLimitException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'Too Many Requests',
        code: 'OTP_LIMIT',
        message:
          'too many sign-in codes requested for this number; try again later',
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface LoginResult extends TokenPair {
  /** ADR-0004: TOTP is mandatory for admin roles. True until the user enrolls. */
  mfaEnrollmentRequired?: boolean;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger('AuthService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly otpSender: OtpSender,
    private readonly audit: AuditService,
    @Inject(APP_ENV) private readonly env: ApiEnv,
  ) {}

  // ── Portal: email + password (+ TOTP for admin roles) ─────────────────────

  async passwordLogin(
    email: string,
    password: string,
    totp?: string,
  ): Promise<LoginResult> {
    const user = await this.prisma.db.user.findUnique({
      where: { email },
      include: {
        credential: true,
        roles: true,
        centreMemberships: {
          include: { centre: { include: { territories: true } } },
        },
        contractorMemberships: true,
      },
    });
    if (!user || user.status !== 'ACTIVE' || !user.credential?.passwordHash) {
      await this.auditLoginFailed(undefined, 'unknown_or_disabled', email);
      throw new UnauthorizedException('invalid credentials');
    }
    const cred = user.credential;
    const now = new Date();
    // A locked account answers exactly like a wrong password, whatever was
    // typed, so the lock cannot be detected or probed from outside.
    if (cred.loginLockedTil && cred.loginLockedTil > now) {
      await this.auditLoginFailed(user.id, 'locked');
      throw new UnauthorizedException('invalid credentials');
    }
    if (!(await argon2.verify(cred.passwordHash!, password))) {
      await this.countPasswordFailure(user.id, cred, now);
      await this.auditLoginFailed(user.id, 'bad_password');
      throw new UnauthorizedException('invalid credentials');
    }

    const roles = user.roles.map((r) => r.role);
    let mfaEnrollmentRequired = false;
    if (isHeadOffice(roles)) {
      if (cred.totpSecret && cred.totpVerifiedAt) {
        const locked = Boolean(cred.totpLockedTil && cred.totpLockedTil > now);
        const valid =
          !locked &&
          Boolean(totp) &&
          authenticator.verify({ token: totp!, secret: cred.totpSecret });
        if (!valid) {
          // Counted only for a code that was actually wrong: sending no code
          // is the ordinary first step of a two-step login form.
          if (!locked && totp) await this.countTotpFailure(user.id, cred, now);
          await this.auditLoginFailed(
            user.id,
            locked ? 'totp_locked' : 'bad_totp',
          );
          throw new UnauthorizedException('TOTP required');
        }
      } else if (this.env.adminMfaEnforce) {
        // No head-office session without a verified authenticator. The user
        // enrols with the token they got when setting their password
        // (ADR-0018); `code` lets a client route them there.
        await this.auditLoginFailed(user.id, 'mfa_not_enrolled');
        throw new UnauthorizedException({
          statusCode: 401,
          error: 'Unauthorized',
          code: 'MFA_ENROLLMENT_REQUIRED',
          message: 'TOTP enrollment required',
        });
      } else {
        // Dev posture: let the session through, flag it so portals force enrollment.
        mfaEnrollmentRequired = true;
      }
    }
    if (cred.loginFailures > 0 || cred.totpFailures > 0)
      await this.prisma.db.credential.update({
        where: { userId: user.id },
        data: { loginFailures: 0, loginFailuresSince: null, totpFailures: 0 },
      });

    const principal = this.toAuthUser(user.id, 'PORTAL', roles, user);
    await this.audit.record({
      actorType: 'user',
      actorId: user.id,
      action: 'auth.login',
      entity: 'User',
      entityId: user.id,
    });
    const pair = await this.tokens.issuePair(principal);
    return mfaEnrollmentRequired ? { ...pair, mfaEnrollmentRequired } : pair;
  }

  // ── Candidate: phone OTP (ADR-0004) ───────────────────────────────────────

  async otpRequest(phone: string): Promise<void> {
    // Sending a code costs money and reaches a real phone. Only to the
    // countries we operate in (production: India), so the bill cannot be
    // run up on foreign numbers. Checked before anything is created.
    const prefixes = this.env.otpAllowedPrefixes;
    if (prefixes.length > 0 && !prefixes.some((p) => phone.startsWith(p)))
      throw new BadRequestException(
        'sign-in codes cannot be sent to this country',
      );
    const existing = await this.prisma.db.user.findUnique({
      where: { phone },
      include: { credential: true },
    });
    // Do not reveal whether the phone maps to a usable account — same
    // response either way. That includes the send limits: a phone that will
    // never be sent a code is counted and limited exactly like one that will.
    const eligible =
      !existing ||
      (existing.kind === 'CANDIDATE' && existing.status === 'ACTIVE');
    if (existing && eligible) {
      const cred = existing.credential;
      if (cred?.otpLockedTil && cred.otpLockedTil > new Date()) return;
      // Resend cooldown: lastSentAt is derivable from the stored expiry.
      // A request swallowed here sends nothing, so it is not counted.
      if (
        cred?.otpExpiresAt &&
        cred.otpExpiresAt.getTime() - OTP_TTL_MS + OTP_RESEND_COOLDOWN_MS >
          Date.now()
      )
        return;
    }
    // Before anything is created: a refused request must not leave an
    // account behind for a number that was never sent a code.
    await this.countOtpSend(phone);
    if (!eligible) return;

    let user = existing;
    if (!user) {
      // Self-registration (OTP-first UX, ADR-0004): unknown phone becomes a
      // minimal candidate account; profile is completed by the candidates
      // module later. Response stays identical — anti-enumeration.
      try {
        user = await this.prisma.db.user.create({
          data: {
            kind: 'CANDIDATE',
            phone,
            name: '',
            credential: { create: {} },
            roles: { create: [{ role: 'CANDIDATE' }] },
          },
          include: { credential: true },
        });
      } catch (e) {
        // Two first requests for one new phone at the same moment: the
        // other one created the account. Its code is the one that gets
        // sent; this request answers exactly as if it had been swallowed
        // by the resend wait. A public endpoint must not answer "already
        // exists" for a phone number.
        if ((e as { code?: string }).code === 'P2002') return;
        throw e;
      }
      await this.audit.record({
        actorType: 'user',
        actorId: user.id,
        action: 'user.self_registered',
        entity: 'User',
        entityId: user.id,
      });
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    await this.prisma.db.credential.upsert({
      where: { userId: user.id },
      update: {
        otpHash: sha256(code),
        otpExpiresAt: new Date(Date.now() + OTP_TTL_MS),
        otpAttempts: 0,
        otpLockedTil: null,
      },
      create: {
        userId: user.id,
        otpHash: sha256(code),
        otpExpiresAt: new Date(Date.now() + OTP_TTL_MS),
      },
    });
    await this.audit.record({
      actorType: 'user',
      actorId: user.id,
      action: 'auth.otp_request',
      entity: 'User',
      entityId: user.id,
    });
    await this.otpSender.send(phone, code);
  }

  /**
   * Count one sign-in code against the limits, or refuse.
   *
   *  per phone  OTP_PER_HOUR an hour, OTP_PER_DAY a day: caps what one
   *             number can be sent, whoever asks.
   *  in total   env.otpHourlyCeiling an hour across all numbers: caps the
   *             bill when someone cycles through numbers.
   *
   * Counted in the database, at the moment a code is about to be sent, so
   * the limits are exact across servers and survive a deploy. The advisory
   * lock makes count-then-insert atomic for one phone.
   */
  private async countOtpSend(phone: string): Promise<void> {
    const now = Date.now();
    const hourAgo = new Date(now - HOUR_MS);
    const dayAgo = new Date(now - DAY_MS);
    const refusal = await this.prisma.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'otp:' + phone}))`;
      const recent = await tx.otpSend.findMany({
        where: { phone, sentAt: { gt: dayAgo } },
        orderBy: { sentAt: 'asc' },
        select: { sentAt: true },
      });
      const inHour = recent.filter((r) => r.sentAt > hourAgo);
      // Retry when the oldest send in the full window ages out of it.
      if (recent.length >= OTP_PER_DAY)
        return { status: 429, wait: recent[0].sentAt.getTime() + DAY_MS - now };
      if (inHour.length >= OTP_PER_HOUR)
        return {
          status: 429,
          wait: inHour[0].sentAt.getTime() + HOUR_MS - now,
        };
      const total = await tx.otpSend.count({
        where: { sentAt: { gt: hourAgo } },
      });
      if (total >= this.env.otpHourlyCeiling) return { status: 503, wait: 0 };
      await tx.otpSend.create({ data: { phone } });
      return null;
    });
    // Housekeeping, outside the lock: this is a counter, not a record.
    await this.prisma.db.otpSend.deleteMany({
      where: { sentAt: { lt: new Date(now - 2 * DAY_MS) } },
    });
    if (!refusal) return;
    if (refusal.status === 503) {
      // No phone number in the log line (CONTRIBUTING: no PII in logs).
      this.logger.error(
        `sign-in code ceiling reached (${this.env.otpHourlyCeiling}/hour across all numbers): refusing to send`,
      );
      throw new ServiceUnavailableException(
        'sign-in codes are temporarily unavailable; try again later',
      );
    }
    throw new OtpLimitException(Math.max(1, Math.ceil(refusal.wait / 1000)));
  }

  async otpVerify(phone: string, code: string): Promise<TokenPair> {
    const user = await this.prisma.db.user.findUnique({
      where: { phone },
      include: { credential: true, roles: true },
    });
    const cred = user?.credential;
    if (!user || !cred?.otpHash || !cred.otpExpiresAt)
      throw new UnauthorizedException('invalid code');
    // Same answer as a wrong code: a lock is not announced.
    if (cred.otpLockedTil && cred.otpLockedTil > new Date())
      throw new UnauthorizedException('invalid code');
    if (cred.otpExpiresAt < new Date())
      throw new UnauthorizedException('code expired');

    if (cred.otpHash !== sha256(code)) {
      const attempts = cred.otpAttempts + 1;
      await this.prisma.db.credential.update({
        where: { userId: user.id },
        data:
          attempts >= OTP_MAX_ATTEMPTS
            ? {
                otpAttempts: 0,
                otpHash: null,
                otpExpiresAt: null,
                otpLockedTil: new Date(Date.now() + OTP_LOCK_MS),
              }
            : { otpAttempts: attempts },
      });
      await this.auditLoginFailed(user.id, 'bad_otp');
      throw new UnauthorizedException('invalid code');
    }

    await this.prisma.db.credential.update({
      where: { userId: user.id },
      data: {
        otpHash: null,
        otpExpiresAt: null,
        otpAttempts: 0,
        otpLockedTil: null,
      },
    });
    const roles = user.roles.map((r) => r.role);
    await this.audit.record({
      actorType: 'user',
      actorId: user.id,
      action: 'auth.login',
      entity: 'User',
      entityId: user.id,
      data: { method: 'otp' },
    });
    return this.tokens.issuePair({
      userId: user.id,
      kind: 'CANDIDATE',
      roles,
      territoryIds: [],
      orgIds: [],
    });
  }

  /**
   * Redeem a single-use set-password link (invite or reset). Public + throttled.
   *
   * For a head-office user with no verified authenticator this also returns
   * a one-time enrolment token (ADR-0018). The link arrived by email, so the
   * token proves control of the mailbox, and it is the only way to enrol
   * without a session. A user who is already enrolled gets none: resetting a
   * password must not be a way to replace someone's second factor.
   */
  async passwordSet(
    token: string,
    newPassword: string,
  ): Promise<{ mfaEnrollmentToken: string | null }> {
    const row = await this.prisma.db.passwordSetToken.findUnique({
      where: { tokenHash: sha256(token) },
    });
    if (!row || row.usedAt || row.expiresAt < new Date())
      throw new UnauthorizedException('invalid or expired link');
    await this.prisma.db.$transaction(async (tx) => {
      await tx.passwordSetToken.update({
        where: { id: row.id },
        data: { usedAt: new Date() },
      });
      await tx.credential.upsert({
        where: { userId: row.userId },
        update: {
          passwordHash: await argon2.hash(newPassword, {
            type: argon2.argon2id,
          }),
        },
        create: {
          userId: row.userId,
          passwordHash: await argon2.hash(newPassword, {
            type: argon2.argon2id,
          }),
        },
      });
    });
    await this.tokens.revokeAll(row.userId);
    await this.audit.record({
      actorType: 'user',
      actorId: row.userId,
      action: 'user.password_set',
      entity: 'User',
      entityId: row.userId,
    });
    const user = await this.prisma.db.user.findUniqueOrThrow({
      where: { id: row.userId },
      include: { roles: true, credential: true },
    });
    const needsEnrolment =
      isHeadOffice(user.roles.map((r) => r.role)) &&
      !user.credential?.totpVerifiedAt;
    return {
      mfaEnrollmentToken: needsEnrolment
        ? await this.issueEnrollToken(user.id)
        : null,
    };
  }

  // ── Enrolment without a session (ADR-0018) ────────────────────────────────

  /**
   * A fresh enrolment token for a user; any earlier unused one stops
   * working. Stored hashed; the raw value is returned once.
   */
  async issueEnrollToken(userId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.prisma.db.totpEnrollToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    });
    await this.prisma.db.totpEnrollToken.create({
      data: {
        userId,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + ENROLL_TOKEN_TTL_MS),
      },
    });
    return token;
  }

  private async liveEnrollToken(token: string) {
    const row = await this.prisma.db.totpEnrollToken.findUnique({
      where: { tokenHash: sha256(token) },
    });
    if (!row || row.usedAt || row.expiresAt < new Date())
      throw new UnauthorizedException('invalid or expired enrolment token');
    return row;
  }

  /** Start enrolment with a token: store an unverified secret, return it to scan. */
  async enrollmentStart(
    token: string,
  ): Promise<{ secret: string; otpauthUri: string }> {
    const row = await this.liveEnrollToken(token);
    return this.storeNewSecret(row.userId);
  }

  /**
   * Finish enrolment with a token: prove possession of the authenticator.
   * Uses the token up and ends any sessions, so the next step is a normal
   * login with a code.
   */
  async enrollmentComplete(token: string, code: string): Promise<void> {
    const row = await this.liveEnrollToken(token);
    await this.verifyAndActivate(row.userId, code);
    await this.prisma.db.totpEnrollToken.update({
      where: { id: row.id },
      data: { usedAt: new Date() },
    });
  }

  /** Self-service password change. Revokes every session — full re-login. */
  async passwordChange(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const cred = await this.prisma.db.credential.findUnique({
      where: { userId },
    });
    if (
      !cred?.passwordHash ||
      !(await argon2.verify(cred.passwordHash, currentPassword))
    ) {
      await this.auditLoginFailed(userId, 'bad_password_change');
      throw new UnauthorizedException('invalid credentials');
    }
    await this.prisma.db.credential.update({
      where: { userId },
      data: {
        passwordHash: await argon2.hash(newPassword, { type: argon2.argon2id }),
      },
    });
    await this.tokens.revokeAll(userId);
    await this.audit.record({
      actorType: 'user',
      actorId: userId,
      action: 'auth.password_changed',
      entity: 'User',
      entityId: userId,
    });
  }

  // ── TOTP enrollment (ADR-0004: mandatory for admin roles) ─────────────────

  /**
   * Start (re-)enrolment from a session. Portal users only.
   *
   * Someone already enrolled must prove it with a current code. Without
   * that check, anyone holding a stolen session could replace the secret
   * and so switch the second factor off.
   */
  async totpEnroll(
    userId: string,
    currentCode?: string,
  ): Promise<{ secret: string; otpauthUri: string }> {
    const user = await this.prisma.db.user.findUniqueOrThrow({
      where: { id: userId },
      include: { credential: true },
    });
    if (user.kind !== 'PORTAL')
      throw new ForbiddenException('two-factor is for portal users');
    const cred = user.credential;
    if (cred?.totpSecret && cred.totpVerifiedAt) {
      if (!currentCode)
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'MFA_ALREADY_ENROLLED',
          message:
            'already enrolled; send the current code to replace the authenticator',
        });
      if (
        !authenticator.verify({ token: currentCode, secret: cred.totpSecret })
      ) {
        await this.auditLoginFailed(userId, 'bad_totp_reenroll');
        throw new UnauthorizedException('invalid code');
      }
    }
    return this.storeNewSecret(userId);
  }

  /** Finish enrolment from a session: prove possession of the new secret. */
  async totpActivate(userId: string, code: string): Promise<void> {
    await this.verifyAndActivate(userId, code);
  }

  private async storeNewSecret(
    userId: string,
  ): Promise<{ secret: string; otpauthUri: string }> {
    const user = await this.prisma.db.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const secret = authenticator.generateSecret();
    await this.prisma.db.credential.upsert({
      where: { userId },
      update: { totpSecret: secret, totpVerifiedAt: null },
      create: { userId, totpSecret: secret },
    });
    await this.audit.record({
      actorType: 'user',
      actorId: userId,
      action: 'auth.totp_enroll_started',
      entity: 'User',
      entityId: userId,
    });
    return {
      secret,
      otpauthUri: authenticator.keyuri(
        user.email ?? user.phone ?? userId,
        'Ursainyk',
        secret,
      ),
    };
  }

  private async verifyAndActivate(userId: string, code: string): Promise<void> {
    const cred = await this.prisma.db.credential.findUnique({
      where: { userId },
    });
    if (!cred?.totpSecret || cred.totpVerifiedAt)
      throw new UnauthorizedException('no enrollment in progress');
    if (!authenticator.verify({ token: code, secret: cred.totpSecret })) {
      await this.auditLoginFailed(userId, 'bad_totp_activation');
      throw new UnauthorizedException('invalid code');
    }
    await this.prisma.db.credential.update({
      where: { userId },
      data: {
        totpVerifiedAt: new Date(),
        totpFailures: 0,
        totpLockedTil: null,
      },
    });
    // Sessions opened before the second factor existed do not outlive it.
    await this.tokens.revokeAll(userId);
    await this.audit.record({
      actorType: 'user',
      actorId: userId,
      action: 'auth.totp_enrolled',
      entity: 'User',
      entityId: userId,
    });
  }

  // ── Shared ────────────────────────────────────────────────────────────────

  async refresh(refreshToken: string): Promise<TokenPair> {
    return this.tokens.rotate(refreshToken, (userId) =>
      this.loadPrincipal(userId),
    );
  }

  async logout(userId: string): Promise<void> {
    await this.tokens.revokeAll(userId);
    await this.audit.record({
      actorType: 'user',
      actorId: userId,
      action: 'auth.logout',
      entity: 'User',
      entityId: userId,
    });
  }

  async loadPrincipal(userId: string): Promise<AuthUser> {
    const user = await this.prisma.db.user.findUniqueOrThrow({
      where: { id: userId },
      include: {
        roles: true,
        credential: { select: { totpVerifiedAt: true } },
        centreMemberships: {
          include: { centre: { include: { territories: true } } },
        },
        contractorMemberships: true,
      },
    });
    if (user.status !== 'ACTIVE')
      throw new UnauthorizedException('user disabled');
    // Refresh re-reads roles, so it must re-check the second factor too. A
    // user who signed in with a password alone and was then granted a
    // head-office role must not be handed a head-office token here.
    if (
      this.env.adminMfaEnforce &&
      isHeadOffice(user.roles.map((r) => r.role)) &&
      !user.credential?.totpVerifiedAt
    )
      throw new UnauthorizedException({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'MFA_ENROLLMENT_REQUIRED',
        message: 'TOTP enrollment required',
      });
    return this.toAuthUser(
      user.id,
      user.kind,
      user.roles.map((r) => r.role),
      user,
    );
  }

  private toAuthUser(
    userId: string,
    kind: AuthUser['kind'],
    roles: Role[],
    user: {
      centreMemberships?: {
        centre: { territories: { territoryId: string }[] };
      }[];
      contractorMemberships?: { orgId: string }[];
    },
  ): AuthUser {
    const territoryIds = [
      ...new Set(
        (user.centreMemberships ?? []).flatMap((m) =>
          m.centre.territories.map((t) => t.territoryId),
        ),
      ),
    ];
    const orgIds = (user.contractorMemberships ?? []).map((m) => m.orgId);
    return { userId, kind, roles, territoryIds, orgIds };
  }

  /**
   * One more wrong password. Counted in a rolling window; at the ceiling the
   * account locks for a while and an alert row is written.
   */
  private async countPasswordFailure(
    userId: string,
    cred: { loginFailures: number; loginFailuresSince: Date | null },
    now: Date,
  ): Promise<void> {
    const inWindow =
      cred.loginFailuresSince !== null &&
      now.getTime() - cred.loginFailuresSince.getTime() < LOGIN_LOCK_MS;
    const failures = inWindow ? cred.loginFailures + 1 : 1;
    if (failures < PASSWORD_FAILURE_CEILING) {
      await this.prisma.db.credential.update({
        where: { userId },
        data: {
          loginFailures: failures,
          loginFailuresSince: inWindow ? cred.loginFailuresSince : now,
        },
      });
      return;
    }
    await this.prisma.db.credential.update({
      where: { userId },
      data: {
        loginFailures: 0,
        loginFailuresSince: null,
        loginLockedTil: new Date(now.getTime() + LOGIN_LOCK_MS),
      },
    });
    await this.auditAccountLocked(userId, 'password_failures');
  }

  /** One more wrong authenticator code, after a correct password. */
  private async countTotpFailure(
    userId: string,
    cred: { totpFailures: number },
    now: Date,
  ): Promise<void> {
    const failures = cred.totpFailures + 1;
    if (failures < TOTP_FAILURE_CEILING) {
      await this.prisma.db.credential.update({
        where: { userId },
        data: { totpFailures: failures },
      });
      return;
    }
    await this.prisma.db.credential.update({
      where: { userId },
      data: {
        totpFailures: 0,
        totpLockedTil: new Date(now.getTime() + LOGIN_LOCK_MS),
      },
    });
    await this.auditAccountLocked(userId, 'totp_failures');
  }

  /** The alert: an account reaching a ceiling is worth someone's attention. */
  private async auditAccountLocked(
    userId: string,
    reason: string,
  ): Promise<void> {
    await this.audit.record({
      actorType: 'service',
      action: 'auth.account_locked',
      entity: 'User',
      entityId: userId,
      data: { reason, minutes: LOGIN_LOCK_MS / 60_000 },
    });
  }

  /**
   * @param email the address typed when no account matched. Recorded as a
   *   keyed hash, never as text: audit rows are permanent, and a bare hash
   *   of an email address is reversible by guessing. The key keeps repeated
   *   attempts on one address correlatable without storing it.
   */
  private async auditLoginFailed(
    actorId: string | undefined,
    reason: string,
    email?: string,
  ): Promise<void> {
    await this.audit.record({
      actorType: 'user',
      actorId,
      action: 'auth.login_failed',
      entity: 'User',
      data: {
        reason,
        ...(email !== undefined && {
          emailHmac: createHmac('sha256', this.env.jwtAccessSecret)
            .update(`audit-email:${email.toLowerCase()}`)
            .digest('hex'),
        }),
      },
    });
  }
}
