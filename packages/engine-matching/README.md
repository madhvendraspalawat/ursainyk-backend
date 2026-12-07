# @ursainyk/engine-matching
Pure matching engine (ADR-0021): who may be suggested for a requirement, in what order, and how a slate is drawn so that what was shown can be learned from.
Rules: no I/O; nothing reads the clock or `Math.random` (time and a seeded generator are passed in); same input, same output; every published figure is pinned in tests. A change to a pinned value is a change to matching and needs a decision, not a test fix.
