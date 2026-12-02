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
