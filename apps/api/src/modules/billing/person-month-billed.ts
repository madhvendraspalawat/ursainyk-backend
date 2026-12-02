import type { Prisma } from '@ursainyk/db';

/**
 * Has this placement's month been billed? True once ANY ledger line exists
 * for the pair. The single definition (ADR-0015): corrections ask it under
 * the period lock, so the answer cannot change while they act on it. Credit
 * notes will turn this into a net position; change it here only.
 */
export async function personMonthBilled(
  tx: Prisma.TransactionClient,
  placementId: string,
  period: string,
): Promise<boolean> {
  const line = await tx.ledgerEntry.findFirst({
    where: { placementId, period },
    select: { id: true },
  });
  return line !== null;
}
