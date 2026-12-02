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
A wrong fact is corrected by a new fact that supersedes it (`revision`, `supersedesId`); facts are never edited. The CURRENT fact for a placement and period is the one nothing supersedes: filter with `CURRENT_FACT` from `@ursainyk/db` whenever facts become money, lists or counts. The due list is the exception: any fact for the month means it was verified.
