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

## Credit notes (ADR-0016)
The only way a billed person-month is reversed.

- `POST /credit-notes` (Finance): issues a note for a placement's month. Nothing changes yet. Not bound by the 60-day correction window; needs no request from the centre.
- `POST /credit-notes/{id}/approve` (another Finance user, or Ops): one transaction writes the invoice credit and the payout clawback (each the exact negative of the line it reverses, whatever today's rate is), supersedes the verification fact with LEFT, and marks the centre's blocked request `CREDITED` if there was one.
- Who may not decide a note: its issuer; a member of the contractor credited; a member of the centre clawed back; the person who filed the request it answers. Checked live in the transaction.
- `CREDIT_NOTE_STALE` (409): the bill no longer matches what the issuer saw. Reject and issue again.
- `POST /credit-notes/{id}/reject`: nothing is reversed; the centre's request stays open.
- `POST /verification-corrections/{id}/dismiss` (Finance or Ops): closes a centre's blocked request without a credit; note required.
- After a credit the month is not billed. If an approved upward correction later says the person was active, the next billing run writes the next cycle at the rate then in force.
- The database enforces the core of this: a reversal line needs an approved credit note for its placement, month and cycle; a note cannot be decided by its issuer; a fact cannot become LEFT while its month has an open bill.
- Credit notes are never returned to centres or contractors. They see net totals with `clawedBackPaise` / `creditedPaise`; a centre sees its own request become `CREDITED` or `DISMISSED`.
