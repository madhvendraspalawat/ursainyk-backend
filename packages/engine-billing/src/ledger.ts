// Ledger vocabulary and arithmetic (ADR-0016). PURE.
//
// The ledger is append-only, so a billed line is undone by a new line that
// reverses it. Charges are positive, reversals are negative, and each
// placement's month is billed in numbered cycles: charge, credit, charge
// again. At any moment a person-month has zero or one OPEN head: an invoice
// line whose cycle has no credit.

export type LedgerKind =
  | 'INVOICE_LINE'
  | 'PAYOUT_LINE'
  | 'INVOICE_CREDIT'
  | 'PAYOUT_CLAWBACK';

/** Which party a line belongs to: the contractor's invoice or the centre's payout. */
export type LedgerSide = 'INVOICE' | 'PAYOUT';

export function sideOf(kind: LedgerKind): LedgerSide {
  switch (kind) {
    case 'INVOICE_LINE':
    case 'INVOICE_CREDIT':
      return 'INVOICE';
    case 'PAYOUT_LINE':
    case 'PAYOUT_CLAWBACK':
      return 'PAYOUT';
  }
}

export function isReversal(kind: LedgerKind): boolean {
  return kind === 'INVOICE_CREDIT' || kind === 'PAYOUT_CLAWBACK';
}

/** The kind that reverses a charge. */
export function reversalOf(
  kind: 'INVOICE_LINE' | 'PAYOUT_LINE',
): 'INVOICE_CREDIT' | 'PAYOUT_CLAWBACK' {
  return kind === 'INVOICE_LINE' ? 'INVOICE_CREDIT' : 'PAYOUT_CLAWBACK';
}

/**
 * Server-built ledger key. A function of exactly the columns the ledger's
 * unique constraint covers, so the two can never disagree.
 */
export function ledgerKey(
  period: string,
  placementId: string,
  kind: LedgerKind,
  cycle: number,
): string {
  return `bill:v2:${period}:${placementId}:${kind}:${cycle}`;
}

export interface LedgerPosition {
  /** Highest cycle that has an invoice line; 0 if the month was never billed. */
  cycle: number;
  /** True when that cycle's invoice line has not been credited. */
  open: boolean;
}

/**
 * Where ONE placement's month stands, from its ledger lines. "Billed" is a
 * question about heads, never about amounts: a line can be 0 paise.
 */
export function positionOf(
  lines: readonly { kind: LedgerKind; cycle: number }[],
): LedgerPosition {
  let cycle = 0;
  for (const l of lines)
    if (l.kind === 'INVOICE_LINE' && l.cycle > cycle) cycle = l.cycle;
  if (cycle === 0) return { cycle: 0, open: false };
  const credited = lines.some(
    (l) => l.kind === 'INVOICE_CREDIT' && l.cycle === cycle,
  );
  return { cycle, open: !credited };
}

/** The cycle a billing run writes into: the open one, or the next after a credit. */
export function billingCycle(position: LedgerPosition): number {
  return position.open ? position.cycle : position.cycle + 1;
}

/** Net per side. Reversals are negative, so a plain sum is the net. */
export function netBySide(
  lines: readonly { kind: LedgerKind; amountPaise: bigint }[],
): { invoicePaise: bigint; payoutPaise: bigint } {
  let invoicePaise = 0n;
  let payoutPaise = 0n;
  for (const l of lines) {
    if (sideOf(l.kind) === 'INVOICE') invoicePaise += l.amountPaise;
    else payoutPaise += l.amountPaise;
  }
  return { invoicePaise, payoutPaise };
}
