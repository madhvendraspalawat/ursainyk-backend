# @ursainyk/matching
The matcher's work against Postgres (ADR-0021): generate suggestions for a requirement and log the slate, expire and withdraw suggestions. The decisions themselves (who passes, in what order, who is shown, with what probability) are made by the pure `@ursainyk/engine-matching`; this package reads the facts, calls it, and writes the result in one transaction.
Functions take the database, the time and the seed as arguments, so they can be run from the worker and from tests alike. Nothing here is Nest or BullMQ.
