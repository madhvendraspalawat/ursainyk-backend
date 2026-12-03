// Ledger arithmetic (ADR-0016): which side a line is on, where a
// person-month stands, and what a month nets to. Pinned: these decide
// whether someone is billed again.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  billingCycle,
  isReversal,
  ledgerKey,
  netBySide,
  positionOf,
  reversalOf,
  sideOf,
  type LedgerKind,
} from '../src';

test('every kind has a side, and reversals pair with their charge', () => {
  assert.equal(sideOf('INVOICE_LINE'), 'INVOICE');
  assert.equal(sideOf('INVOICE_CREDIT'), 'INVOICE');
  assert.equal(sideOf('PAYOUT_LINE'), 'PAYOUT');
  assert.equal(sideOf('PAYOUT_CLAWBACK'), 'PAYOUT');
  assert.equal(reversalOf('INVOICE_LINE'), 'INVOICE_CREDIT');
  assert.equal(reversalOf('PAYOUT_LINE'), 'PAYOUT_CLAWBACK');
  const kinds: LedgerKind[] = ['INVOICE_LINE', 'PAYOUT_LINE', 'INVOICE_CREDIT', 'PAYOUT_CLAWBACK'];
  assert.deepEqual(kinds.filter(isReversal), ['INVOICE_CREDIT', 'PAYOUT_CLAWBACK']);
});

test('position through bill, credit, bill again, credit again', () => {
  const lines: { kind: LedgerKind; cycle: number }[] = [];
  assert.deepEqual(positionOf(lines), { cycle: 0, open: false });
  assert.equal(billingCycle(positionOf(lines)), 1); // never billed: write cycle 1

  lines.push({ kind: 'INVOICE_LINE', cycle: 1 }, { kind: 'PAYOUT_LINE', cycle: 1 });
  assert.deepEqual(positionOf(lines), { cycle: 1, open: true });
  assert.equal(billingCycle(positionOf(lines)), 1); // open: a rerun collides, writes nothing

  lines.push({ kind: 'INVOICE_CREDIT', cycle: 1 }, { kind: 'PAYOUT_CLAWBACK', cycle: 1 });
  assert.deepEqual(positionOf(lines), { cycle: 1, open: false });
  assert.equal(billingCycle(positionOf(lines)), 2); // credited: the next bill is cycle 2

  lines.push({ kind: 'INVOICE_LINE', cycle: 2 });
  assert.deepEqual(positionOf(lines), { cycle: 2, open: true });

  lines.push({ kind: 'INVOICE_CREDIT', cycle: 2 });
  assert.deepEqual(positionOf(lines), { cycle: 2, open: false });
  assert.equal(billingCycle(positionOf(lines)), 3);
});

test('billed is about heads, not amounts: a 0-paise line still counts', () => {
  assert.equal(positionOf([{ kind: 'INVOICE_LINE', cycle: 1 }]).open, true);
  // A payout line alone is not a billed head.
  assert.deepEqual(positionOf([{ kind: 'PAYOUT_LINE', cycle: 1 }]), { cycle: 0, open: false });
});

test('net per side is a plain sum, because reversals are negative', () => {
  assert.deepEqual(
    netBySide([
      { kind: 'INVOICE_LINE', amountPaise: 200000n },
      { kind: 'PAYOUT_LINE', amountPaise: 60000n },
      { kind: 'INVOICE_CREDIT', amountPaise: -200000n },
      { kind: 'PAYOUT_CLAWBACK', amountPaise: -60000n },
      { kind: 'INVOICE_LINE', amountPaise: 300000n },
      { kind: 'PAYOUT_LINE', amountPaise: 90000n },
    ]),
    { invoicePaise: 300000n, payoutPaise: 90000n },
  );
  assert.deepEqual(netBySide([]), { invoicePaise: 0n, payoutPaise: 0n });
});

test('the ledger key is built from exactly the constrained columns', () => {
  assert.equal(
    ledgerKey('2026-10', 'p-1', 'INVOICE_LINE', 1),
    'bill:v2:2026-10:p-1:INVOICE_LINE:1',
  );
  assert.notEqual(
    ledgerKey('2026-10', 'p-1', 'INVOICE_LINE', 1),
    ledgerKey('2026-10', 'p-1', 'INVOICE_LINE', 2),
  );
});
