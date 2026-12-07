import { sample, shuffled, type Rng } from './rng';
import type { Scored } from './rules';

// Drawing a slate (ADR-0021).
//
// R, the retrieval set, is the first RETRIEVAL_FACTOR × K of the ranked
// candidates. Its first K are the exploit set; the rest are the band, B of
// them. Each of the K slots explores with probability eps. With n slots
// exploring, m = min(n, B) of them, chosen uniformly among the exploring
// slots, each give their place to a band candidate drawn uniformly without
// replacement. The shown candidates are then put in a random order.
//
// Because the replaced slots are chosen uniformly, every exploit candidate
// is replaced with the same probability, and every band candidate is shown
// with the same probability. With M = E[min(n, B)], n ~ Binomial(K, eps):
//
//     P(exploit candidate shown) = 1 − M / K
//     P(band candidate shown)    = M / B
//
// These are logged with every candidate in R, shown or not. They are what
// makes it possible to ask later how a different ranking would have done.

/** Size of the retrieval set, as a multiple of the slate size. */
export const RETRIEVAL_FACTOR = 3;

/** E[min(n, b)] for n ~ Binomial(k, eps). */
export function expectedExplored(k: number, b: number, eps: number): number {
  if (k <= 0 || b <= 0 || eps <= 0) return 0;
  if (eps >= 1) return Math.min(k, b); // every slot explores
  let total = 0;
  let pmf = Math.pow(1 - eps, k); // P(n = 0)
  for (let n = 0; n <= k; n++) {
    total += pmf * Math.min(n, b);
    pmf = (pmf * (k - n) * eps) / ((n + 1) * (1 - eps)); // P(n + 1) from P(n)
  }
  return total;
}

/** Chance of being shown, for a candidate in the exploit set and in the band. */
export function inclusionPropensities(
  k: number,
  b: number,
  eps: number,
): { exploit: number; band: number } {
  const m = expectedExplored(k, b, eps);
  return { exploit: k > 0 ? 1 - m / k : 0, band: b > 0 ? m / b : 0 };
}

export interface SlateItem<T> {
  item: T;
  /** Score from the ranker that ordered the retrieval set. */
  score: number;
  /** 1-based place in the ranked retrieval set. */
  baseRank: number;
  /** Chance this candidate had of being shown. Always > 0 for a shown one. */
  propensity: number;
  shown: boolean;
  /** Shown from the band, in place of an exploit candidate. */
  explored: boolean;
  /** 1-based place in the list as shown, or null if not shown. */
  position: number | null;
}

/**
 * @param ranked candidates that passed every filter and cap, best first
 * @param slots  how many to show (K); fewer are shown if fewer are available
 * @param eps    exploration rate, 0 to 1
 * @returns every candidate in the retrieval set, in ranked order
 */
export function drawSlate<T>(
  ranked: readonly Scored<T>[],
  slots: number,
  eps: number,
  rng: Rng,
): SlateItem<T>[] {
  if (eps < 0 || eps > 1) throw new Error('eps must be between 0 and 1');
  const retrieval = ranked.slice(0, Math.max(0, slots) * RETRIEVAL_FACTOR);
  const k = Math.min(Math.max(0, slots), retrieval.length);
  const b = retrieval.length - k;
  const p = inclusionPropensities(k, b, eps);

  const items: SlateItem<T>[] = retrieval.map((s, i) => ({
    item: s.item,
    score: s.score,
    baseRank: i + 1,
    propensity: i < k ? p.exploit : p.band,
    shown: i < k,
    explored: false,
    position: null,
  }));
  if (k === 0) return items;

  // One draw per slot, in slot order, so a seed always replays the same way.
  const exploring: number[] = [];
  for (let slot = 0; slot < k; slot++) if (rng.next() < eps) exploring.push(slot);
  const m = Math.min(exploring.length, b);
  if (m > 0) {
    const giveUp = sample(exploring, m, rng);
    const bandIndexes = Array.from({ length: b }, (_, i) => k + i);
    const takeIn = sample(bandIndexes, m, rng);
    for (const slot of giveUp) items[slot].shown = false;
    for (const index of takeIn) {
      items[index].shown = true;
      items[index].explored = true;
    }
  }

  const order = shuffled(
    items.filter((i) => i.shown),
    rng,
  );
  order.forEach((item, i) => (item.position = i + 1));
  return items;
}
