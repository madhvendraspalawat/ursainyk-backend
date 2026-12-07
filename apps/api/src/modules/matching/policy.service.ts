import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MATCH_POLICY_DEFAULTS,
  type MatchPolicyPatch,
} from '@ursainyk/contracts';
import {
  withGlobalScope,
  type MatchPolicyState,
  type Prisma,
  type Territory,
} from '@ursainyk/db';
import { closeOpenAutoSuggestions, syncModelStatus } from '@ursainyk/matching';
import { Clock } from '../../common/clock';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

/** The settings an edit can change; what an event and its audit row name. */
const SETTINGS = [
  'mode',
  'explorationRate',
  'holdoutRate',
  'maxOpenPerCandidate',
  'suggestionTtlDays',
  'cooldownDays',
] as const;
type Setting = (typeof SETTINGS)[number];
type Settings = Pick<MatchPolicyState, Setting> & { killSwitch: boolean };

export interface MatchPolicyView extends Settings {
  territoryId: string;
  territoryCode: string;
  generating: boolean;
  rollbackCount: number;
  version: number;
  updatedAt: Date | null;
}

function settingsOf(state: MatchPolicyState | null): Settings {
  return state
    ? {
        mode: state.mode,
        killSwitch: state.killSwitch,
        explorationRate: state.explorationRate,
        holdoutRate: state.holdoutRate,
        maxOpenPerCandidate: state.maxOpenPerCandidate,
        suggestionTtlDays: state.suggestionTtlDays,
        cooldownDays: state.cooldownDays,
      }
    : { ...MATCH_POLICY_DEFAULTS };
}

function toView(
  territory: Territory,
  state: MatchPolicyState | null,
): MatchPolicyView {
  const settings = settingsOf(state);
  return {
    territoryId: territory.id,
    territoryCode: territory.code,
    ...settings,
    generating: settings.mode !== 'OFF' && !settings.killSwitch,
    rollbackCount: state?.rollbackCount ?? 0,
    version: state?.version ?? 0,
    updatedAt: state?.updatedAt ?? null,
  };
}

/**
 * The matcher's state per territory (ADR-0021): whether it makes suggestions
 * there, how, and the switch that stops it.
 *
 * A territory with no row is OFF with the defaults, at version 0. Every
 * change is one transaction: the territory row is locked so changes to one
 * territory run one after another, then the state, a MatchPolicyEvent with
 * the settings before and after, and the audit row last (it holds the chain
 * lock until commit).
 */
@Injectable()
export class MatchPolicyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  async list(): Promise<{ items: MatchPolicyView[] }> {
    const territories = await this.prisma.db.territory.findMany({
      include: { matchPolicy: true },
      orderBy: { code: 'asc' },
    });
    return { items: territories.map((t) => toView(t, t.matchPolicy)) };
  }

  async get(territoryId: string): Promise<MatchPolicyView> {
    const territory = await this.prisma.db.territory.findUnique({
      where: { id: territoryId },
      include: { matchPolicy: true },
    });
    if (!territory) throw new NotFoundException('territory not found');
    return toView(territory, territory.matchPolicy);
  }

  /** Switch on or off, or change settings. Guarded by `expectedVersion`. */
  async patch(
    actor: AuthUser,
    territoryId: string,
    input: MatchPolicyPatch,
  ): Promise<MatchPolicyView> {
    const { expectedVersion, ...wanted } = input;
    return this.change(actor, territoryId, (state) => {
      const version = state?.version ?? 0;
      if (expectedVersion !== version)
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'POLICY_VERSION_CONFLICT',
          message: 'the policy changed since it was read: read it again',
          version,
        });
      const before = settingsOf(state);
      const after: Settings = { ...before, ...wanted };
      const changed = SETTINGS.filter((k) => before[k] !== after[k]);
      if (changed.length === 0) return null;
      const kind = !changed.includes('mode')
        ? 'CONFIG_CHANGED'
        : after.mode === 'OFF'
          ? 'DISABLED'
          : before.mode === 'LEARNED'
            ? 'DEMOTED' // back to rules by hand
            : 'ENABLED';
      return { after, kind, changed };
    });
  }

  /** Stop, or allow, generation in a territory. Says the same thing twice safely. */
  async setKillSwitch(
    actor: AuthUser,
    territoryId: string,
    on: boolean,
    note?: string,
  ): Promise<MatchPolicyView> {
    return this.change(
      actor,
      territoryId,
      (state) => {
        const before = settingsOf(state);
        if (before.killSwitch === on) return null;
        return {
          after: { ...before, killSwitch: on },
          kind: on ? 'KILLED' : 'UNKILLED',
          changed: ['killSwitch'],
        };
      },
      note,
    );
  }

  private async change(
    actor: AuthUser,
    territoryId: string,
    decide: (
      state: MatchPolicyState | null,
    ) => { after: Settings; kind: string; changed: string[] } | null,
    note?: string,
  ): Promise<MatchPolicyView> {
    // Under the unrestricted scope: stopping the matcher reaches into the
    // territory's suggestions, which are row-secured.
    return withGlobalScope(
      this.prisma.db,
      async (tx: Prisma.TransactionClient) => {
        // The territory row always exists, so it is the lock: two changes to
        // one territory, including the very first, run one after the other.
        await tx.$queryRaw`SELECT 1 FROM "Territory" WHERE "id" = ${territoryId} FOR NO KEY UPDATE`;
        const territory = await tx.territory.findUnique({
          where: { id: territoryId },
        });
        if (!territory) throw new NotFoundException('territory not found');
        const state = await tx.matchPolicyState.findUnique({
          where: { territoryId },
        });
        const decision = decide(state);
        if (!decision) return toView(territory, state);

        const { after, kind, changed } = decision;
        // A person took the territory off the learned ranker. That is a
        // decision against it, so the matcher may not put it back by itself:
        // the next promotion here needs approval again.
        const leftLearned =
          state?.mode === 'LEARNED' && after.mode !== 'LEARNED';
        const saved = state
          ? await tx.matchPolicyState.update({
              where: { territoryId },
              data: {
                ...after,
                version: state.version + 1,
                ...(leftLearned && {
                  firstPromotionApprovedAt: null,
                  firstPromotionApprovedById: null,
                }),
              },
            })
          : await tx.matchPolicyState.create({
              data: { territoryId, ...after },
            });
        // The model it was serving may now serve nobody.
        if (leftLearned) await syncModelStatus(tx, state.activeModelId);
        // Stopping means stopping: what the matcher has open in the territory
        // is taken back, not left for centres to act on for days. It says
        // nothing against those suggestions, so they are left out of learning.
        if (kind === 'KILLED')
          await closeOpenAutoSuggestions(
            tx,
            { territoryId },
            'WITHDRAWN',
            'MATCHING_STOPPED',
            this.clock.now(),
          );
        await tx.matchPolicyEvent.create({
          data: {
            territoryId,
            kind,
            actorType: 'user',
            actorId: actor.userId,
            before: settingsOf(state),
            after,
            note: note ?? null,
          },
        });
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: `matching.${kind.toLowerCase()}`,
            entity: 'MatchPolicy',
            entityId: territoryId,
            data: { changed }, // setting names only
          },
          tx,
        );
        return toView(territory, saved);
      },
    );
  }
}
