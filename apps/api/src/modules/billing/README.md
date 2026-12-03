# billing module
Invoice runs from verification results via @ursainyk/engine-billing; ledger (append-only); collections status.

## Billing runs (ADR-0005, ADR-0013)
- `POST /billing/runs` prices every billable verification fact for a period and appends ledger lines.
- The ledger allows one line per placement, period and kind, so a month can be rerun freely: existing lines are skipped, lines for late facts are appended, nothing is repriced.
- The request `idempotencyKey` is a correlation id recorded in the audit log. It does not decide what is billed.
- Ledger lines, the `billing.run_completed` outbox event and the `billing.run` audit row are written in one transaction.
- Response: `linesWritten` / `linesSkipped`, `writtenTotals` (this run) and `periodLedgerTotals` (the month so far). `totals` is deprecated.
- A run is refused (400) unless the period has ended in India time: the month in progress and future months cannot be billed.
- A run bills current facts only (ADR-0015) and holds the exclusive period lock from before it reads them, so a correction and a run for the same month never interleave.

## Reversals and cycles (ADR-0016)
- The ledger has four kinds: `INVOICE_LINE` and `PAYOUT_LINE` (charges, non-negative), `INVOICE_CREDIT` and `PAYOUT_CLAWBACK` (reversals, negative). A sum over a side is the net.
- Each placement's month is billed in cycles. A reversal carries the cycle of the line it reverses; billing a credited month writes the next cycle. The database keeps at most one uncredited invoice line per placement and month.
- "Billed" means an open head: `personMonthBilled()` in `person-month-billed.ts`. Use `positionOf` / `billingCycle` / `netBySide` from `@ursainyk/engine-billing` rather than counting lines or testing amounts.
- A credit and its clawback must be inserted in one statement; the database refuses half a reversal.
- `GET /billing/invoices` and `GET /payouts`: `totalPaise` is net; `creditedPaise` / `clawedBackPaise` is the amount reversed; `lines` counts heads charged.
