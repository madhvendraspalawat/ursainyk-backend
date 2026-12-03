# placements module
Applications & placements lifecycle (matched → shortlisted → interview → selected → joined → left).

## One placement per candidate and requirement (ADR-0014)
- `POST /placements` is create-or-get: 201 with a new placement, 200 with the existing one when the pair already has it.
- `PlacementsService.createInTx` is the single creation path; matching's accept calls it inside its own transaction.
- The `placement.create` audit row is written in the same transaction, and only when a placement was really created.

## Joining date
- Moving to JOINED stamps `joinedAt`: the current time, or 12:00 India time on the optional `joinedOn` date.
- `joinedOn` is for a joining recorded late. It cannot be in the future, or more than 31 days before the placement was created. It is recorded in the `placement.stage` audit row.
- The joining month is the first month that can be verified and billed.
