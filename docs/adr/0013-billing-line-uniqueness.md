# ADR-0013: One ledger line per placement, period and kind

**Status:** accepted · **Date:** 2026-12-02

## Context

ADR-0005 made the ledger append-only and required an idempotency key on every money-moving write. The first billing implementation built that key from the caller's key (`${clientKey}:${placementId}:${kind}`) and relied on it alone. Two faults followed:

- Running a month again with a different client key wrote every line a second time, so the contractor was invoiced twice and the centre paid twice.
- The key left out the period, so reusing one client key for another month silently skipped every placement that key had billed before.

Late verification facts are normal: a centre may verify placements after Finance has run the month. A month therefore has to be re-runnable; refusing a period that already has lines is not an option.

## Decision

Refines ADR-0005.

**The invariant lives in the database.** `LedgerEntry` has a unique constraint on `(placementId, period, kind)`. A placement gets at most one invoice line and one payout line per period, whoever calls and whatever key they send.

**Runs are additive.** A billing run inserts with `ON CONFLICT DO NOTHING`. Lines already in the ledger are skipped; lines for facts that arrived since the last run are appended. Existing lines are never changed or repriced: a late line uses the rate in force when its run executes.

**The ledger key is built by the server:** `bill:v1:{period}:{placementId}:{kind}`. It is a function of the constrained columns, so the two unique constraints cannot disagree for lines written by a billing run. ADR-0005's requirement still holds: every ledger row carries a key.

**The client `idempotencyKey` is a correlation id.** It stays required on `POST /billing/runs` for compatibility and is recorded in the `billing.run` audit row. It no longer decides what is billed.

**A run proves its own outcome.** A conflict-skipping insert does not say which constraint caused a skip. After inserting, the run checks that every line it computed is present in the ledger for the period and aborts the transaction otherwise, so a silent under-bill cannot happen.

**A run is one transaction.** Reading facts, inserting ledger lines, emitting the outbox event (ADR-0010) and writing the audit row commit together or not at all. The audit row is the last statement, because the audit chain lock (ADR-0012) is held from that insert until commit.

**Two rules the above depends on:**

- *Insert order is fixed:* invoice lines then payout lines, each sorted by `placementId`. Concurrent runs for the same period then take index locks in the same order and cannot deadlock; the later one waits for the earlier one to commit and skips its lines.
- *Isolation is READ COMMITTED.* The scoped-transaction helpers do not allow changing it. Under snapshot isolation the audit chain trigger would read a stale previous hash and fork the chain, and a conflicting insert would raise a serialization error instead of skipping.

## Consequences

- A month can be run any number of times, by anyone, with any key; each placement is billed exactly once.
- A line written at a wrong rate cannot be fixed by rerunning. Corrections need a compensating entry of a new kind (credit note, adjustment), which is not built yet.
- That future work must revisit this constraint: several adjustments of one kind for the same placement and period would collide with it. Relaxing it is an index change plus a new ADR.
- Rates are read at run time and recorded in the audit row, not snapshotted per period. Per-period rate history, if needed, is separate work.
- The migration refuses to apply if duplicate `(placementId, period, kind)` groups already exist. The append-only trigger blocks deleting them, so such a database must be reset (development) or resolved by an explicit, audited owner action (anything holding real money rows).
