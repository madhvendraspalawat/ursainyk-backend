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
