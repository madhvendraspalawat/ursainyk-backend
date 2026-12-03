# verification module
Monthly active-verification cycles per territory; feeds billing and win-back lists.

## Which months can be recorded
A fact becomes an invoice line and a payout line, so `POST /verifications` accepts it only when:
- the placement is JOINED (PLACED is not verifiable);
- the period is not in the future (the India-time month in progress is allowed);
- the period is not before the month of joining.

`GET /verifications/due` applies the same rules: it lists placements that had joined by the end of the period, and refuses a future period. The worker's daily reminder uses the same predicate.

Periods and India-time dates come from `@ursainyk/engine-billing` (`period.ts`); "now" comes from the injectable `Clock`.

The fact, its outbox event, its audit row and its decision row are written in one transaction.

## Corrections (ADR-0015)
A wrong fact is corrected by a new fact that supersedes it (`revision`, `supersedesId`, `correctionId`); facts are never edited. The CURRENT fact for a placement and period is the one nothing supersedes: filter with `CURRENT_FACT` from `@ursainyk/db` whenever facts become money, lists or counts. The due list is the exception: any fact for the month means it was verified.

`POST /verifications/{id}/corrections` is the one write path. The server derives the direction from the engine's `isBillable()`:
- **Down** (billable → LEFT) and **neutral** (ACTIVE ↔ WON_BACK): the centre alone, applied at once (201).
- **Up** (LEFT → billable): recorded as PENDING (202); it takes effect when Finance, ESM Manager or Ops approves. The approver must be a different user and not a member of the centre that would be paid.
- **Down on a billed person-month**: refused with 409 `PERSON_MONTH_BILLED`, and recorded as a `BLOCKED_BILLED` row for Finance. It needs a credit note (ADR-0016, billing module): when one is approved the row becomes `CREDITED`; head office can also close it as `DISMISSED`.
- A period can be corrected until 60 days after it ends (India time). The window binds when the centre files; approval may come later.

Every attempt is a `VerificationCorrection` row, never deleted. The database refuses a superseding fact that has no applied or approved correction matching it, so the approval is not a service-only convention. Free text (`reason`, `decisionNote`) can be erased and is never written to audit rows or outbox events; the audit log carries the reason code.

Writes take the shared period lock (a billing run holds it exclusive) and the exclusive person-month lock, then write audit rows last. If a billing run holds the period for more than 3 seconds the answer is 503 `PERIOD_BUSY`: retry.

After an approved upward correction on a month that has already been run, the lines appear on the next billing rerun of that month. `GET /audit/anomalies` → `corrections.needsBillingRun` lists months with billable current facts and no invoice line.
