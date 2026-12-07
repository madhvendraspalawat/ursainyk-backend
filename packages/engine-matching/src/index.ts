// @ursainyk/engine-matching — who may be suggested, in what order, and how a
// slate is drawn so it can be learned from (ADR-0021).
//
// PURE functions only. No I/O, no clock, no Math.random: time and a seeded
// generator are passed in. Same input, same output, always.
export * from './types';
export * from './filters';
export * from './features';
export * from './rules';
export * from './headcount';
export * from './rng';
export * from './slate';
export * from './reward';
export * from './explain';
