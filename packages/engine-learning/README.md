# @ursainyk/engine-learning
Pure learning engine (ADR-0021): fit a correction to the rules ranker from logged slates, judge it against rules on data it was not fitted on, and decide whether it may be promoted or must be rolled back.
Rules: no I/O; nothing reads the clock or `Math.random`; same input, same output. The gate's thresholds are constants here (`GATE_V1`): loosening one is a reviewed change, and the simulator in `test/` must still pass.
