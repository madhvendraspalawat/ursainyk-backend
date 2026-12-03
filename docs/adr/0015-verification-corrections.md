# ADR-0015: Verification facts are corrected by superseding facts

**Status:** accepted · **Date:** 2026-12-02

## Context

A monthly verification fact drives a contractor invoice line and a centre payout line (ADR-0005, ADR-0013). Facts are immutable and there was one per placement and period, so a fact entered wrongly could not be fixed at all. ADR-0005 said corrections are new facts, never edits, but no mechanism existed.

A correction is not neutral: changing LEFT to ACTIVE creates money for the centre that makes the change, changing ACTIVE to LEFT removes it, and a correction can race the billing run that reads the fact.

## Decision

Refines ADR-0005 and extends ADR-0013. Neither is edited.

**A correction is a new fact that supersedes the wrong one.** `Verification` has a `revision` (1 for the original) and a unique `supersedesId` pointing at the fact it replaces. The original row is never updated; the append-only trigger is unchanged. Uniqueness moves from `(placementId, period)` to `(placementId, period, revision)`.

**One current fact per placement and period, enforced by the database.** Because `supersedesId` is unique, a fact is superseded at most once. An insert guard requires a superseding fact to be for the same placement and period, carry the next revision, and change the outcome. The chain is therefore linear.

**One definition of "current".** The current fact is the one nothing supersedes: `CURRENT_FACT` in `@ursainyk/db`. Billing, the win-back list, analytics, centre summaries, anomaly totals and the worker's digest filter on it. The due list does not: any fact for the month, current or superseded, means the month was verified. `ORIGINAL_FACT` is the fact as first recorded.

**Direction decides who may correct.** The direction is derived by the server from the engine's `isBillable()`, never chosen by the client:

- *Down* (billable to LEFT): the centre alone, effective at once, with a reason. A delay here risks billing someone who has left, which cannot be undone without a credit note.
- *Neutral* (ACTIVE to WON_BACK or back): the centre alone, effective at once, with a reason. No money moves.
- *Up* (LEFT to billable): the centre requests; it takes effect only when approved by Finance, ESM Manager or Ops. Until then billing uses the old fact. The approver must be a different user and must not be a member of the centre that would be paid; both are checked in the service at approval time, and the first also by a database constraint.

Every attempt is a `VerificationCorrection` row, and a superseding fact must be backed by one that is applied or approved, targets the fact being superseded, and records its old and new outcome. That is checked by the insert guard, so the approval gate does not rest on the service alone.

**Window.** A period can be corrected until 60 days after it ends, India time. The window binds when the centre files; a request filed in time may be approved later. After the window every correction is refused. A head-office path is deferred.

**Billed months.** A person-month is billed if any ledger line exists for the placement and period. An approved upward correction on a billed month gets its lines on the next billing rerun, at the current rate (ADR-0013). A downward correction on a billed month is refused: reversing a line needs a credit note, which does not exist yet. The refusal is recorded as a `BLOCKED_BILLED` correction so Finance has the backlog.

**Locks.** Two transaction-scoped advisory locks, both in the two-integer form so they cannot collide with the audit chain's single-key lock:

- *Period lock:* a billing run holds it exclusive from before it reads facts; corrections, approvals and rejections hold it shared. A run cannot bill a fact that is being superseded, and a correction cannot pass its "not billed" check while the line is being written. Corrections wait a bounded time for it and otherwise answer "retry".
- *Person-month lock:* corrections, approvals and rejections hold it exclusive, so each reads settled state for that placement and period.

Lock order in every transaction: period lock, person-month lock, correction-row claim, inserts in a fixed order, outbox, audit chain lock last. Nothing is acquired after the audit chain lock, which preserves ADR-0013's no-deadlock property. This depends on READ COMMITTED, as ADR-0013 does.

**Free text can be erased.** A correction's reason code is fixed vocabulary and goes into the audit log. Its free-text reason and decision note may hold personal data, so they stay out of audit rows and outbox payloads, and the correction guard permits exactly one further change to a row: setting them to NULL.

**Training data.** Decision events for verification outcomes carry the revision, and a correction's event records what it corrected and the direction, so a consumer can take the latest revision per subject and period.

## Consequences

- A wrong fact can be fixed, with who, when and why on record, and money follows the latest fact.
- The approval gate covers changes of mind only. A centre still records the first fact unapproved; anomaly signals remain the control there.
- A centre cannot undo its own mistaken "left": reverting it is an upward change and needs approval.
- A month wrongly billed as active has no remedy until credit notes exist; it waits in the backlog.
- An approved upward correction on a billed month is unbilled until Finance reruns that month. A "needs rerun" signal is the only prompt.
- ESM Manager both approves and can create centre logins. A different-user check cannot see one person using two logins; approvals per approver and requester pair are reported as a signal instead.
- Credit notes will have to: add ledger kinds and revisit ADR-0013's unique constraint (a re-bill after a credit would be skipped today); add a correction status for resolving a blocked row and replace the correction guard, in two migrations because a new enum value cannot be used in the migration that adds it; and define the head-office path after the window.
- `Verification.notes`, free text on the immutable fact itself, has the erasure problem this ADR avoids for corrections. It is not solved here.
