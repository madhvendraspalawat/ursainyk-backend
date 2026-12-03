# ADR-0016: Reversals and billing cycles

**Status:** accepted · **Date:** 2026-12-03

## Context

The ledger is append-only (ADR-0005) and held one line per placement, period and kind (ADR-0013). So a month billed in error had no remedy: ADR-0015 could only refuse a downward correction of a billed person-month and park it as a backlog item. The contractor stayed invoiced, and the centre stayed paid, for someone who had left.

Two further requirements shape the fix. The invoice reversal and the centre's payout clawback must happen together. And a credited month must be billable again if the credit itself turns out to be wrong, without ever allowing two live bills for one head.

## Decision

Refines ADR-0013 and ADR-0015. Neither is edited.

**A billed line is undone by a reversal line.** Two ledger kinds are added: `INVOICE_CREDIT` reverses an `INVOICE_LINE`, `PAYOUT_CLAWBACK` reverses a `PAYOUT_LINE`. Reversals are stored **negative**, charges non-negative, and a CHECK ties the sign to the kind. A plain sum over a side is therefore the net; no reader needs sign logic.

**Months are billed in cycles.** `LedgerEntry.cycle` starts at 1. The unique constraint of ADR-0013 becomes `(placementId, period, kind, cycle)`. A reversal carries the cycle of the line it reverses; billing a credited month writes the next cycle. ADR-0013's mechanics are otherwise unchanged: a billing run inserts with `ON CONFLICT DO NOTHING` and then proves every computed line is present.

**The ledger key** becomes `bill:v2:{period}:{placementId}:{kind}:{cycle}`: still a function of exactly the constrained columns. Lines written under the v1 key are cycle 1 and collide with a rerun on the unique constraint, so nothing is billed twice across the change.

**Invariant, enforced by the database on insert:**

1. A charge in cycle n > 1 exists only if cycle n − 1 has been credited, and no charge may enter a cycle that already has a credit.
2. A reversal exists only for a charge of its own cycle, with exactly the negated amount and the same contractor or centre, and at most once.
3. A payout line exists only alongside the invoice line of its cycle. Where a cycle has a payout line, the invoice credit and the payout clawback are written together or not at all.

So a placement's month has zero or one **open head** (an invoice line whose cycle has no credit), never two. A retried run, credit or re-bill collides on the unique constraint.

Rules 1 and 2 and the first half of 3 are a row trigger. The pairing rule is a statement-level trigger over the inserted rows, not a deferred constraint: it fails inside the INSERT rather than at commit, where nothing could catch it and the audit row would already be written. A writer must therefore insert both reversal lines in one statement.

**"Billed" means an open head,** not a positive amount: a payout line can legitimately be 0 paise. `personMonthBilled()` is the single definition.

**A reversal reverses what was written.** Its amount is the negated amount of the line itself; rates are never consulted. A month billed again is priced at the rate in force when that run executes (ADR-0013's existing rule for late lines), so a re-bill after a rate change differs from the original invoice.

**Projections are net.** Invoice and payout totals are the net of their side, with the reversed amount reported beside them as a positive figure and reversal lines not counted as lines billed. This changes the meaning of `totalPaise` from gross to net; the contract version is bumped to mark it.

**A credit note carries the reversal** (the workflow lands with the credit-note change):

- Finance issues it; a second person approves it. Nothing takes effect until approval. The decider may not be the issuer, a member of the contractor being credited, a member of the centre being clawed back, or the person who filed the centre's blocked request.
- Approval is one transaction that changes the fact and the money together: a correction row, both reversal lines, the superseding LEFT fact, and the resolution of the centre's blocked request if there is one. A credit with the fact still active would be re-billed by the next run.
- The database refuses a reversal line that does not belong to an approved credit note for its placement, period and cycle, and refuses a fact becoming LEFT while its person-month has an open head. Together with the note's issuer-is-not-decider constraint, "a billed month is corrected only by a credit note a second person approved" is a database rule.
- Credit notes are not bound by ADR-0015's 60-day window: Finance may issue one whenever the error is found, with or without a centre request.

**Locks.** A credit-note approval takes the shared period lock and the exclusive person-month lock, like a correction (ADR-0015); a billing run holds the period lock exclusive. The lock order is unchanged: period, person-month, row claims, inserts, outbox, audit chain last. The invariant above is checked by triggers that read the ledger, so it is sound only for writers that hold these locks. Every writer in the API does.

## Consequences

- A month billed in error can be put right, with both parties' money reversed in one step and the reason, issuer and approver on record.
- A person-month can go through bill, credit and bill again any number of times; each state is visible in the ledger and none is edited.
- `totalPaise` on invoice and payout projections now means net. Clients that showed it as the amount billed must use it as the amount owed.
- A re-billed month may cost the contractor a different amount than the original invoice if the rate changed in between.
- After ADR-0015's 60-day window, a mistaken credit note cannot be undone: the centre can no longer file the upward request and no head-office upward path exists.
- Whole lines only. Partial credits and rate adjustments are not possible with this model.
- Credit notes carry no legal number. Numbering belongs with invoice documents, which do not exist yet.
