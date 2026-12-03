// Set-password links (invite, password reset, two-factor reset).
//
// The token is created at the moment the email is sent, by whoever sends
// it, and exists in exactly two places: the email, and (hashed) the
// PasswordSetToken row. It is never written to the outbox or to a queue,
// where a failed job would keep it for as long as the job is kept.
import { createHash, randomBytes } from 'node:crypto';
import type { PrismaClient } from './generated/prisma/client';

export const SET_PASSWORD_LINK_TTL_MS = 48 * 3600 * 1000;

/**
 * Issue a fresh single-use set-password token for a user and return it.
 * Any earlier unused token of theirs stops working: only the newest link
 * is live, so a retried send never leaves two.
 */
export async function mintSetPasswordToken(
  db: PrismaClient,
  userId: string,
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  await db.$transaction([
    db.passwordSetToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: now },
    }),
    db.passwordSetToken.create({
      data: {
        userId,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(now.getTime() + SET_PASSWORD_LINK_TTL_MS),
      },
    }),
  ]);
  return token;
}

/** The link the portal opens. `portalBaseUrl` has no trailing slash. */
export function setPasswordLink(portalBaseUrl: string, token: string): string {
  return `${portalBaseUrl}/set-password?token=${token}`;
}
