# ADR-0014: One placement per candidate and requirement; create-or-get

**Status:** accepted · **Date:** 2026-12-02

## Context

A placement is what gets verified each month and billed (ADR-0005, ADR-0013). Nothing stopped two placements existing for the same candidate and requirement, and each would be verified and billed on its own. It happened through ordinary use: a create sent twice (double click, offline replay), a direct create followed by accepting a match suggestion for the same pair, two accepts racing, an accept retried after failing halfway, or a dismiss racing an accept.

## Decision

**The invariant lives in the database.** `Placement` has a unique constraint on `(candidateId, requirementId)`. This is safe because a placement has no terminal state: the existing row can always continue through the pipeline.

**Creating a placement is create-or-get on that pair.** `POST /placements` returns the existing placement (200) when the pair already has one, and a new one (201) otherwise. The existing-pair lookup runs before the eligibility checks, so a replay still succeeds after the requirement has closed. If the pair exists but is not visible to the caller, the answer is 409.

**Accepting a suggestion is one transaction:** claim the suggestion with a conditional update (`status = SUGGESTED`), create-or-get the placement, then write the audit and decision rows. If the pair is not placeable the claim rolls back. Accepting an already-accepted suggestion is a replay and returns the same result. Dismiss uses the same conditional claim, so it cannot overwrite an accept.

**Audit and decision rows are written inside the transaction, last, and only for a real change.** Once replays are silent, an audit row written after commit could be lost for good by a crash in between. Replays write nothing, which keeps the audit log and the training data (ADR-0012) free of duplicates.

**Scope.** CONTRIBUTING requires idempotency keys on mobile-originated writes. For placement creation the pair is the natural key, so it serves as that key. This ADR does not change the rule for other writes.

## Consequences

- One person and one job yield one placement, by whichever path and however many times it is requested.
- A client cannot tell from the body alone whether its request created the placement; the status code (201 or 200) says so.
- This is not a "one job per person" rule: a candidate can still be in the pipeline, or joined, for several requirements. That rule needs an end state for placements (left, dropped), which does not exist yet. When it is added, this constraint must be revisited: a person re-placed into the same requirement after leaving would collide with it.
- Headcount is not enforced: placements can exceed a requirement's headcount.
- The migration refuses to apply if duplicate pairs exist. Duplicates carrying verification facts cannot be merged, because those facts are append-only; such a database must be reset (development) or resolved by an explicit, audited owner action.
