import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { withGlobalScope } from '@ursainyk/db';
import { AuditService } from '../src/modules/audit/audit.service';
import { createApp, db, login, seedPlaceablePair, teardown } from './helpers';

interface PlacementBody {
  id: string;
  candidateId: string;
  requirementId: string;
}
interface DecisionBody {
  id: string;
  status: 'SUGGESTED' | 'ACCEPTED' | 'DISMISSED';
  placementId: string | null;
}

/**
 * ADR-0014: one placement per candidate and requirement. A placement is what
 * gets verified and billed every month, so every path that can produce one
 * (direct create, accepting a suggestion, retries and races of either) must
 * converge on a single row.
 */
describe('placements: one per candidate and requirement (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let esm: string;
  let ops: string;

  const createPlacement = (pair: {
    candidateId: string;
    requirementId: string;
  }) =>
    request(http)
      .post('/placements')
      .set('authorization', `Bearer ${esm}`)
      .send({
        candidateId: pair.candidateId,
        requirementId: pair.requirementId,
      });

  const suggest = async (pair: {
    candidateId: string;
    requirementId: string;
  }): Promise<string> => {
    const res = await request(http)
      .post('/matching/suggestions')
      .set('authorization', `Bearer ${ops}`)
      .send({
        candidateId: pair.candidateId,
        requirementId: pair.requirementId,
      })
      .expect(201);
    return (res.body as { id: string }).id;
  };

  const decide = (suggestionId: string, decision: 'accept' | 'dismiss') =>
    request(http)
      .post(`/matching/suggestions/${suggestionId}/${decision}`)
      .set('authorization', `Bearer ${esm}`);

  const placementsFor = (pair: {
    candidateId: string;
    requirementId: string;
  }) =>
    withGlobalScope(db(), (tx) =>
      tx.placement.findMany({
        where: {
          candidateId: pair.candidateId,
          requirementId: pair.requirementId,
        },
      }),
    );

  const auditCount = (action: string, entityId: string) =>
    db().auditLog.count({ where: { action, entityId } });

  /** MATCHING decision rows with `label` for a candidate (via its pseudonym). */
  const decisionCount = async (candidateId: string, label: string) => {
    const pseudonym = await db().subjectPseudonym.findUnique({
      where: {
        subjectType_subjectId: {
          subjectType: 'candidate',
          subjectId: candidateId,
        },
      },
    });
    if (!pseudonym) return 0;
    return db().decisionEvent.count({
      where: { decisionType: 'MATCHING', subjectKey: pseudonym.key, label },
    });
  };

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
    [esm, ops] = await Promise.all([
      login(app, 'esm@dev.local'),
      login(app, 'ops@dev.local'),
    ]);
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('POST /placements', () => {
    it('a repeat request returns the same placement: 201 then 200, one audit row', async () => {
      const pair = await seedPlaceablePair();
      const first = await createPlacement(pair).expect(201);
      const second = await createPlacement(pair).expect(200);
      const id = (first.body as PlacementBody).id;
      expect((second.body as PlacementBody).id).toBe(id);
      expect(await placementsFor(pair)).toHaveLength(1);
      expect(await auditCount('placement.create', id)).toBe(1);
    });

    it('two requests racing leave one placement', async () => {
      const pair = await seedPlaceablePair();
      const [a, b] = await Promise.all([
        createPlacement(pair),
        createPlacement(pair),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 201]);
      expect((a.body as PlacementBody).id).toBe((b.body as PlacementBody).id);
      expect(await placementsFor(pair)).toHaveLength(1);
    });

    it('a replay still succeeds after the requirement has closed', async () => {
      const pair = await seedPlaceablePair();
      const first = await createPlacement(pair).expect(201);
      await withGlobalScope(db(), (tx) =>
        tx.requirement.update({
          where: { id: pair.requirementId },
          data: { status: 'CLOSED' },
        }),
      );
      const replay = await createPlacement(pair).expect(200);
      expect((replay.body as PlacementBody).id).toBe(
        (first.body as PlacementBody).id,
      );
    });

    it('the database itself rejects a second placement for the pair', async () => {
      const pair = await seedPlaceablePair();
      await createPlacement(pair).expect(201);
      await expect(
        withGlobalScope(db(), (tx) =>
          tx.placement.create({
            data: {
              candidateId: pair.candidateId,
              requirementId: pair.requirementId,
              territoryId: pair.territoryId,
            },
          }),
        ),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('a failed audit write rolls the placement back', async () => {
      const pair = await seedPlaceablePair();
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await createPlacement(pair).expect(500);
      } finally {
        spy.mockRestore();
      }
      expect(await placementsFor(pair)).toHaveLength(0);
      await createPlacement(pair).expect(201); // nothing half-written
    });
  });

  describe('accepting a suggestion', () => {
    it('after a direct create, accept links the existing placement', async () => {
      const pair = await seedPlaceablePair();
      const direct = await createPlacement(pair).expect(201);
      const suggestionId = await suggest(pair);
      const res = await decide(suggestionId, 'accept').expect(201);
      const body = res.body as DecisionBody;
      expect(body.status).toBe('ACCEPTED');
      expect(body.placementId).toBe((direct.body as PlacementBody).id);
      expect(await placementsFor(pair)).toHaveLength(1);
      // The placement was not created by the accept: still one create row.
      expect(await auditCount('placement.create', body.placementId!)).toBe(1);
    });

    it('a repeated accept is a replay: same result, no second audit or decision row', async () => {
      const pair = await seedPlaceablePair();
      const suggestionId = await suggest(pair);
      const first = await decide(suggestionId, 'accept').expect(201);
      const second = await decide(suggestionId, 'accept').expect(201);
      expect((second.body as DecisionBody).placementId).toBe(
        (first.body as DecisionBody).placementId,
      );
      expect(await placementsFor(pair)).toHaveLength(1);
      expect(await auditCount('match.accept', suggestionId)).toBe(1);
      expect(await decisionCount(pair.candidateId, 'accepted')).toBe(1);
    });

    it('two accepts racing leave one placement and one decision', async () => {
      const pair = await seedPlaceablePair();
      const suggestionId = await suggest(pair);
      const [a, b] = await Promise.all([
        decide(suggestionId, 'accept'),
        decide(suggestionId, 'accept'),
      ]);
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      expect((a.body as DecisionBody).placementId).toBe(
        (b.body as DecisionBody).placementId,
      );
      expect(await placementsFor(pair)).toHaveLength(1);
      expect(await auditCount('match.accept', suggestionId)).toBe(1);
      expect(await decisionCount(pair.candidateId, 'accepted')).toBe(1);
    });

    it('accept racing dismiss ends in exactly one outcome', async () => {
      const pair = await seedPlaceablePair();
      const suggestionId = await suggest(pair);
      const [accept, dismiss] = await Promise.all([
        decide(suggestionId, 'accept'),
        decide(suggestionId, 'dismiss'),
      ]);
      expect([accept.status, dismiss.status].sort()).toEqual([201, 400]);
      const final = await db().matchSuggestion.findUniqueOrThrow({
        where: { id: suggestionId },
      });
      const placements = await placementsFor(pair);
      if (accept.status === 201) {
        expect(final.status).toBe('ACCEPTED');
        expect(placements).toHaveLength(1);
      } else {
        expect(final.status).toBe('DISMISSED');
        expect(placements).toHaveLength(0);
      }
    });

    it('dismiss cannot overwrite an accepted suggestion, nor accept a dismissed one', async () => {
      const accepted = await seedPlaceablePair();
      const acceptedId = await suggest(accepted);
      await decide(acceptedId, 'accept').expect(201);
      await decide(acceptedId, 'dismiss').expect(400);
      expect(
        (
          await db().matchSuggestion.findUniqueOrThrow({
            where: { id: acceptedId },
          })
        ).status,
      ).toBe('ACCEPTED');

      const dismissed = await seedPlaceablePair();
      const dismissedId = await suggest(dismissed);
      const res = await decide(dismissedId, 'dismiss').expect(201);
      expect((res.body as DecisionBody).placementId).toBeNull();
      await decide(dismissedId, 'accept').expect(400);
      expect(await placementsFor(dismissed)).toHaveLength(0);
    });

    it('when the pair is not placeable the suggestion stays open', async () => {
      const pair = await seedPlaceablePair();
      const suggestionId = await suggest(pair);
      await withGlobalScope(db(), (tx) =>
        tx.requirement.update({
          where: { id: pair.requirementId },
          data: { status: 'CLOSED' },
        }),
      );
      await decide(suggestionId, 'accept').expect(404);
      expect(
        (
          await db().matchSuggestion.findUniqueOrThrow({
            where: { id: suggestionId },
          })
        ).status,
      ).toBe('SUGGESTED');
      expect(await placementsFor(pair)).toHaveLength(0);
    });

    it('a failed audit write rolls back the placement and the claim', async () => {
      const pair = await seedPlaceablePair();
      const suggestionId = await suggest(pair);
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await decide(suggestionId, 'accept').expect(500);
      } finally {
        spy.mockRestore();
      }
      expect(await placementsFor(pair)).toHaveLength(0);
      expect(
        (
          await db().matchSuggestion.findUniqueOrThrow({
            where: { id: suggestionId },
          })
        ).status,
      ).toBe('SUGGESTED');
      await decide(suggestionId, 'accept').expect(201);
    });
  });

  it('the audit chain stays intact through races and rollbacks', async () => {
    const [row] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(row.broken).toBeNull();
  });
});
