import type { FeatureKey, FeatureVector } from './features';

/** Something that turns a pair's features into a score; higher ranks first. */
export interface Ranker {
  readonly version: string;
  score(features: FeatureVector): number;
}

/**
 * The rules ranker. A fixed weighted sum, written to be explained to a
 * centre in one breath: a stronger profile first, then someone already in
 * the city, then whoever has waited longest, with a small step down for
 * someone centres keep turning away.
 *
 * Changing a weight changes who is suggested first. Do it deliberately and
 * under a new version: logged slates name the version that ranked them.
 */
export const RULES_V1_WEIGHTS: Readonly<Partial<Record<FeatureKey, number>>> = {
  profileScore: 0.4,
  sameCity: 0.15,
  waitingTime: 0.15,
  relevantMeetsMinimum: 0.1,
  experienceSurplus: 0.1,
  flexibleElsewhere: 0.05,
  priorDismissals: -0.05,
};

export const RULES_V1: Ranker = {
  version: 'rules-v1',
  score(features: FeatureVector): number {
    let total = 0;
    for (const [key, weight] of Object.entries(RULES_V1_WEIGHTS))
      total += weight * features[key as FeatureKey];
    return total;
  },
};

export interface Scored<T> {
  item: T;
  score: number;
}

/**
 * Highest score first. Ties go to `tieBreak` order (ascending), so the
 * result never depends on the order the candidates arrived in.
 */
export function rank<T>(
  scored: readonly Scored<T>[],
  tieBreak: (item: T) => string,
): Scored<T>[] {
  return [...scored].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ka = tieBreak(a.item);
    const kb = tieBreak(b.item);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}
