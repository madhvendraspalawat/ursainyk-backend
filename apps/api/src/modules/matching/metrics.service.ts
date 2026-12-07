import { Injectable } from '@nestjs/common';
import type { MatchMetricsQuery } from '@ursainyk/contracts';
import { withGlobalScope, type MatchArm } from '@ursainyk/db';
import {
  addDays,
  istDate,
  istNoon,
  nextPeriodStart,
  periodOf,
  previousPeriod,
} from '@ursainyk/engine-billing';
import { canPermission } from '@ursainyk/rbac';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

const HALF_DAY_MS = 12 * 60 * 60 * 1000;
/** Default window, in days, ending today. */
const DEFAULT_DAYS = 90;
/** A count below this (and above zero) is withheld from readers who only look. */
export const SMALL_CELL = 5;

const COUNTS = [
  'slates',
  'shown',
  'explored',
  'open',
  'accepted',
  'dismissed',
  'expired',
  'withdrawn',
  'joined',
  'matured',
  'rewardMonths',
] as const;
type CountKey = (typeof COUNTS)[number];

export type MetricsRow = { territoryId: string; arm: MatchArm } & Record<
  CountKey,
  number | null
> & { meanReward: number | null; suppressed: boolean };

/** 00:00 India time on a calendar date. */
const startOfDay = (date: string) =>
  new Date(istNoon(date).getTime() - HALF_DAY_MS);

/**
 * How the matcher is doing, per territory and arm (ADR-0021): what it
 * showed, what centres did with it, and how the placements lasted. Counts
 * only; nothing here names a candidate, a centre's staff or a contractor.
 *
 * Whoever may act on the matcher (Ops, Super Admin) sees every figure. A
 * reader who may only look (ESM Manager) does not see a small count: in a
 * territory with a handful of placements, "one person left in month two"
 * is one person.
 */
@Injectable()
export class MatchMetricsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  async metrics(actor: AuthUser, q: MatchMetricsQuery) {
    const full = canPermission(actor.roles, 'matching_policy:update');
    let to = q.to ?? istDate(this.clock.now());
    let from = q.from ?? addDays(to, -DEFAULT_DAYS);
    if (!full) {
      // A reader who may only look gets whole, finished calendar months.
      // With any window allowed, two windows a day apart would give away
      // exactly the small count that is being withheld.
      const lastFinished = previousPeriod(periodOf(this.clock.now()));
      const lastDay = istDate(
        new Date(nextPeriodStart(lastFinished).getTime() - 1),
      );
      if (to > lastDay) to = lastDay;
      else
        to = istDate(new Date(nextPeriodStart(to.slice(0, 7)).getTime() - 1));
      if (from > to) from = to;
      from = `${from.slice(0, 7)}-01`;
    }
    const window = { gte: startOfDay(from), lt: startOfDay(addDays(to, 1)) };
    const territory = q.territoryId && { territoryId: q.territoryId };

    const { slates, exposures } = await withGlobalScope(
      this.prisma.db,
      async (tx) => ({
        slates: await tx.matchSlate.groupBy({
          by: ['territoryId', 'arm'],
          where: { generatedAt: window, ...territory },
          _count: true,
        }),
        exposures: await tx.matchExposure.findMany({
          where: { shownAt: window, ...territory },
          select: {
            territoryId: true,
            outcome: true,
            slateItem: {
              select: { explored: true, slate: { select: { arm: true } } },
            },
            reward: {
              select: {
                reward: true,
                joined: true,
                status: true,
                censored: true,
              },
            },
          },
        }),
      }),
    );

    const rows = new Map<string, MetricsRow>();
    const row = (territoryId: string, arm: MatchArm): MetricsRow => {
      const key = `${territoryId}:${arm}`;
      let r = rows.get(key);
      if (!r) {
        r = {
          territoryId,
          arm,
          ...(Object.fromEntries(COUNTS.map((k) => [k, 0])) as Record<
            CountKey,
            number
          >),
          meanReward: null,
          suppressed: false,
        };
        rows.set(key, r);
      }
      return r;
    };
    const add = (r: MetricsRow, key: CountKey, n = 1) => {
      r[key] = (r[key] ?? 0) + n;
    };

    for (const s of slates) row(s.territoryId, s.arm).slates = s._count;
    for (const e of exposures) {
      const r = row(e.territoryId, e.slateItem.slate.arm);
      add(r, 'shown');
      if (e.slateItem.explored) add(r, 'explored');
      add(r, e.outcome.toLowerCase() as CountKey);
      if (e.reward?.joined) add(r, 'joined');
      if (
        e.reward &&
        e.reward.status !== 'OPEN' &&
        !e.reward.censored &&
        e.reward.reward !== null
      ) {
        add(r, 'matured');
        add(r, 'rewardMonths', e.reward.reward);
      }
    }

    const items = [...rows.values()]
      .sort(
        (a, b) =>
          a.territoryId.localeCompare(b.territoryId) ||
          a.arm.localeCompare(b.arm),
      )
      .map((r) => {
        const matured = r.matured ?? 0;
        const out: MetricsRow = {
          ...r,
          meanReward: matured > 0 ? (r.rewardMonths ?? 0) / matured : null,
        };
        if (full) return out;
        for (const key of COUNTS) {
          const n = out[key];
          if (n !== null && n > 0 && n < SMALL_CELL) {
            out[key] = null;
            out.suppressed = true;
          }
        }
        // A withheld count must not be recoverable from the others: the
        // totals it is part of are withheld with it, and so is a mean that
        // would give it away.
        if (out.suppressed) {
          out.shown = null;
          out.matured = null;
          out.rewardMonths = null;
          out.meanReward = null;
        }
        return out;
      });
    return { from, to, items };
  }
}
