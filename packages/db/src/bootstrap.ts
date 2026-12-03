// Bringing up a real environment (ADR-0017, ADR-0018).
//
// The development seed creates accounts with a published password and
// refuses to run outside development. A production database still needs two
// things the seed used to be the only source of:
//
//   reference data  notification templates and the scoring preset, without
//                   which invites cannot be emailed and profiles cannot be
//                   scored;
//   a first admin   a Super Admin who gets in through an emailed
//                   set-password link, like every user after them.
//
// Both are idempotent: running them again changes nothing.
import { createHash, randomBytes } from 'node:crypto';
import type { PrismaClient } from './generated/prisma/client';

const SET_PASSWORD_LINK_TTL_MS = 48 * 3600 * 1000;

interface Template {
  key: string;
  channel: 'SMS' | 'EMAIL';
  locale: string;
  subject?: string;
  body: string;
}

/** Version 1 of every message the platform sends. Copy is edited in the database afterwards. */
export const REFERENCE_TEMPLATES: Template[] = [
  { key: 'candidate.approved', channel: 'SMS', locale: 'en', body: 'Hi {{name}}, your Ursainyk profile is approved. Your score: {{score}}.' },
  { key: 'candidate.approved', channel: 'SMS', locale: 'hi', body: 'नमस्ते {{name}}, आपकी Ursainyk प्रोफ़ाइल स्वीकृत हो गई है। स्कोर: {{score}}।' },
  { key: 'candidate.approved', channel: 'SMS', locale: 'kn', body: 'ನಮಸ್ಕಾರ {{name}}, ನಿಮ್ಮ Ursainyk ಪ್ರೊಫೈಲ್ ಅನುಮೋದನೆಯಾಗಿದೆ. ಸ್ಕೋರ್: {{score}}.' },
  { key: 'candidate.rejected', channel: 'SMS', locale: 'en', body: 'Hi {{name}}, your profile needs changes. Visit your nearest centre for help.' },
  { key: 'placement.joined', channel: 'SMS', locale: 'en', body: 'Congratulations {{name}}! Your joining is confirmed. All the best!' },
  { key: 'candidate.approved', channel: 'EMAIL', locale: 'en', subject: 'Profile approved', body: 'Hi {{name}},\n\nYour profile was approved. Score: {{score}}.\n\n— Ursainyk' },
  { key: 'verification.reminder', channel: 'EMAIL', locale: 'en', subject: 'Monthly verification due — {{period}}', body: 'Hi {{name}},\n\n{{count}} placed candidates at {{centre}} still need their {{period}} verification. Please complete them in the portal.\n\n— Ursainyk' },
  { key: 'retention.winback', channel: 'EMAIL', locale: 'en', subject: 'Win-back list — {{period}}', body: 'Hi {{name}},\n\n{{count}} candidates from {{centre}} left in {{period}}. See the win-back list in the portal — a call may bring them back.\n\n— Ursainyk' },
  { key: 'user.invited', channel: 'EMAIL', locale: 'en', subject: 'Set up your Ursainyk account', body: 'Hi {{name}},\n\nAn account was created for you. Set your password here (link valid 48h, single use):\n{{link}}\n\n— Ursainyk' },
];

/** docs/DELIVERABLES.md: qualification 25, education 15, total exp 20, relevant exp 20, language 10, location flexibility 10. */
export const DEFAULT_SCORING_PRESET = {
  name: 'default-v1',
  weights: {
    qualification: 25,
    education: 15,
    totalExp: 20,
    relevantExp: 20,
    language: 10,
    locationFlexibility: 10,
  },
} as const;

export interface BillingRatesInput {
  /** Contractor price per active head per month, in paise. */
  pricePerActiveHeadPaise: number;
  /** Centre share of that price, in basis points (3000 = 30%). */
  esmShareBp: number;
}

export interface ReferenceResult {
  templatesCreated: number;
  scoringPresetCreated: boolean;
  /** 'created' | 'kept' (already set, not touched) | 'not-set' (no rates given and none exist). */
  billingRates: 'created' | 'kept' | 'not-set';
}

/**
 * Create whatever reference data is missing. Never overwrites: a template
 * or rate someone has since edited stays as they left it.
 *
 * Billing rates are money and are never invented: they are written only if
 * passed in and not already set. Without them a billing run refuses.
 */
export async function bootstrapReference(
  db: PrismaClient,
  opts: { billingRates?: BillingRatesInput } = {},
): Promise<ReferenceResult> {
  let templatesCreated = 0;
  for (const t of REFERENCE_TEMPLATES) {
    const where = {
      key_channel_locale_version: {
        key: t.key,
        channel: t.channel,
        locale: t.locale,
        version: 1,
      },
    };
    if (await db.notificationTemplate.findUnique({ where })) continue;
    await db.notificationTemplate.create({ data: { ...t, version: 1 } });
    templatesCreated++;
  }

  let scoringPresetCreated = false;
  if (!(await db.scoringPreset.findFirst({ where: { name: DEFAULT_SCORING_PRESET.name } }))) {
    // Active only if nothing else is: never displace a preset in use.
    const anyActive = await db.scoringPreset.findFirst({ where: { active: true } });
    await db.scoringPreset.create({
      data: {
        name: DEFAULT_SCORING_PRESET.name,
        weights: DEFAULT_SCORING_PRESET.weights,
        active: !anyActive,
      },
    });
    scoringPresetCreated = true;
  }

  let billingRates: ReferenceResult['billingRates'] = 'kept';
  const existingRates = await db.systemConfig.findUnique({ where: { key: 'billing.rates' } });
  if (!existingRates) {
    if (opts.billingRates) {
      const { pricePerActiveHeadPaise, esmShareBp } = opts.billingRates;
      if (!Number.isInteger(pricePerActiveHeadPaise) || pricePerActiveHeadPaise < 0)
        throw new Error('billing price must be a whole number of paise, 0 or more');
      if (!Number.isInteger(esmShareBp) || esmShareBp < 0 || esmShareBp > 10_000)
        throw new Error('centre share must be whole basis points from 0 to 10000');
      await db.systemConfig.create({
        data: { key: 'billing.rates', value: { pricePerActiveHeadPaise, esmShareBp } },
      });
      billingRates = 'created';
    } else {
      billingRates = 'not-set';
    }
  }
  return { templatesCreated, scoringPresetCreated, billingRates };
}

export interface BootstrapAdminResult {
  userId: string;
  /** False when a user with this email already existed: nothing was changed. */
  created: boolean;
}

/**
 * Create a Super Admin with no password and email them a set-password link.
 * Redeeming it also yields their two-factor enrolment token (ADR-0018), so
 * this is the whole way in: no password is ever chosen, printed or returned
 * here, and the link is never shown to whoever runs the command.
 *
 * Refuses if a Super Admin already exists, unless `additional` is set: the
 * intended use is the first one or two accounts of an environment. After
 * that, Super Admins create users through the API.
 */
export async function bootstrapAdmin(
  db: PrismaClient,
  opts: { email: string; name: string; portalBaseUrl: string; additional?: boolean },
): Promise<BootstrapAdminResult> {
  const email = opts.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('email is not valid');
  const name = opts.name.trim();
  if (name === '') throw new Error('name is required');
  const base = opts.portalBaseUrl.replace(/\/+$/, '');

  const existing = await db.user.findUnique({ where: { email } });
  if (existing) return { userId: existing.id, created: false };

  const superAdmins = await db.roleAssignment.count({ where: { role: 'SUPER_ADMIN' } });
  if (superAdmins > 0 && !opts.additional)
    throw new Error(
      'a Super Admin already exists; pass --additional to create another, or create users through the API',
    );
  if (!(await db.notificationTemplate.findFirst({ where: { key: 'user.invited', channel: 'EMAIL', active: true } })))
    throw new Error(
      'the invite email template is missing; run the reference bootstrap first, or the link could never be sent',
    );

  const token = randomBytes(32).toString('base64url');
  return db.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        kind: 'PORTAL',
        email,
        name,
        credential: { create: {} },
        roles: { create: [{ role: 'SUPER_ADMIN' }] },
      },
    });
    await tx.passwordSetToken.create({
      data: {
        userId: user.id,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(Date.now() + SET_PASSWORD_LINK_TTL_MS),
      },
    });
    await tx.outbox.create({
      data: {
        eventType: 'user.invited',
        payload: { userId: user.id, link: `${base}/set-password?token=${token}` },
      },
    });
    // No human actor: this ran from a deploy task. Super Admin tier.
    await tx.auditLog.create({
      data: {
        actorType: 'service',
        action: 'user.bootstrap_admin',
        entity: 'User',
        entityId: user.id,
        data: { role: 'SUPER_ADMIN', additional: Boolean(opts.additional) },
        visibility: 'SUPER',
      },
    });
    return { userId: user.id, created: true };
  });
}
