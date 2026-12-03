import type { Prisma } from '@ursainyk/db';
import { positionOf } from '@ursainyk/engine-billing';

/**
 * Is this placement's month billed right now? True when it has an OPEN
 * head: an invoice line whose cycle has not been credited (ADR-0016). A
 * credited month is not billed, and can be billed again.
 *
 * The single definition (ADR-0015): corrections ask it under the period
 * lock, so the answer cannot change while they act on it.
 */
export async function personMonthBilled(
  tx: Prisma.TransactionClient,
  placementId: string,
  period: string,
): Promise<boolean> {
  const lines = await tx.ledgerEntry.findMany({
    where: {
      placementId,
      period,
      kind: { in: ['INVOICE_LINE', 'INVOICE_CREDIT'] },
    },
    select: { kind: true, cycle: true },
  });
  return positionOf(lines).open;
}
