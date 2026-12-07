import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { withGlobalScope } from '@ursainyk/db';
import { AuditService } from '../src/modules/audit/audit.service';
import {
  createApp,
  db,
  login,
  seedOtherCentre,
  seedPlaceablePair,
  teardown,
} from './helpers';

interface SuggestionBody {
  id: string;
  status: string;
  code?: string;
}
interface Pair {
  candidateId: string;
  requirementId: string;
}

/**
 * A suggestion is recorded once, with its audit trail, or not at all.
 *
 * Proposing a pair again returns the same suggestion and writes nothing
 * more: the decision log is what a matcher learns from, so a retry must not
 * look like a second proposal. And a pair is only proposed where a centre
 * could act on it: inside one territory.
 */
describe('matching: proposing a pair (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let ops: string;
  let esm: string;

  const suggest = (pair: Pair) =>
    request(http)
      .post('/matching/suggestions')
      .set('authorization', `Bearer ${ops}`)
      .send({
        requirementId: pair.requirementId,
        candidateId: pair.candidateId,
      });

  const rowsFor = (pair: Pair) =>
    db().matchSuggestion.findMany({
      where: {
        requirementId: pair.requirementId,
        candidateId: pair.candidateId,
      },
    });

  const auditFor = (id: string) =>
    db().auditLog.count({
      where: { action: 'match.suggest', entityId: id },
    });

  /** MATCHING decisions labelled `suggested` for a candidate. */
  async function decisionsFor(candidateId: string): Promise<number> {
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
      where: {
        decisionType: 'MATCHING',
        subjectKey: pseudonym.key,
        label: 'suggested',
      },
    });
  }

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
    [ops, esm] = await Promise.all([
      login(app, 'ops@dev.local'),
      login(app, 'esm@dev.local'),
    ]);
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('once per pair', () => {
    it('the first proposal writes one audit row and one decision; a repeat writes none', async () => {
      const pair = await seedPlaceablePair();
      const first = (await suggest(pair).expect(201)).body as SuggestionBody;
      expect(await auditFor(first.id)).toBe(1);
      expect(await decisionsFor(pair.candidateId)).toBe(1);

      const again = (await suggest(pair).expect(201)).body as SuggestionBody;
      expect(again.id).toBe(first.id);
      expect(await rowsFor(pair)).toHaveLength(1);
      expect(await auditFor(first.id)).toBe(1);
      expect(await decisionsFor(pair.candidateId)).toBe(1);
    });

    it('proposing a dismissed pair again returns it as it is, still dismissed', async () => {
      const pair = await seedPlaceablePair();
      const first = (await suggest(pair).expect(201)).body as SuggestionBody;
      await request(http)
        .post(`/matching/suggestions/${first.id}/dismiss`)
        .set('authorization', `Bearer ${esm}`)
        .expect(201);
      const again = (await suggest(pair).expect(201)).body as SuggestionBody;
      expect(again.id).toBe(first.id);
      expect(again.status).toBe('DISMISSED');
      expect(await auditFor(first.id)).toBe(1);
    });

    it('two proposals racing leave one suggestion and one audit row', async () => {
      const pair = await seedPlaceablePair();
      const [a, b] = await Promise.all([suggest(pair), suggest(pair)]);
      expect([a.status, b.status]).toEqual([201, 201]);
      const rows = await rowsFor(pair);
      expect(rows).toHaveLength(1);
      expect(await auditFor(rows[0].id)).toBe(1);
      expect(await decisionsFor(pair.candidateId)).toBe(1);
    });

    it('a failed audit write rolls the suggestion back', async () => {
      const pair = await seedPlaceablePair();
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await suggest(pair).expect(500);
      } finally {
        spy.mockRestore();
      }
      expect(await rowsFor(pair)).toHaveLength(0);
      expect(await decisionsFor(pair.candidateId)).toBe(0);
      await suggest(pair).expect(201); // nothing half-written
    });
  });

  describe('the pair must share a territory', () => {
    const refused = async (pair: Pair) => {
      const res = await suggest(pair).expect(409);
      expect((res.body as SuggestionBody).code).toBe('TERRITORY_MISMATCH');
      expect(await rowsFor(pair)).toHaveLength(0);
    };

    it('a candidate in another territory is refused', async () => {
      const pair = await seedPlaceablePair();
      const other = await seedOtherCentre();
      await withGlobalScope(db(), (tx) =>
        tx.candidate.update({
          where: { id: pair.candidateId },
          data: { territoryId: other.territoryId },
        }),
      );
      await refused(pair);
    });

    it('a candidate with no territory is refused', async () => {
      const pair = await seedPlaceablePair();
      await withGlobalScope(db(), (tx) =>
        tx.candidate.update({
          where: { id: pair.candidateId },
          data: { territoryId: null },
        }),
      );
      await refused(pair);
    });

    it('a requirement with no territory is refused', async () => {
      const pair = await seedPlaceablePair();
      await withGlobalScope(db(), (tx) =>
        tx.requirement.update({
          where: { id: pair.requirementId },
          data: { territoryId: null },
        }),
      );
      await refused(pair);
    });
  });

  describe('listing', () => {
    it('pages through with a cursor, each suggestion once', async () => {
      const { requirementId } = await seedPlaceablePair();
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const { candidateId } = await seedPlaceablePair();
        const res = await suggest({ requirementId, candidateId }).expect(201);
        ids.push((res.body as SuggestionBody).id);
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res: request.Response = await request(http)
          .get('/matching/suggestions')
          .query({
            requirementId,
            limit: 2,
            ...(cursor && { cursor }),
          })
          .set('authorization', `Bearer ${ops}`)
          .expect(200);
        const body = res.body as {
          items: SuggestionBody[];
          nextCursor: string | null;
        };
        seen.push(...body.items.map((s) => s.id));
        cursor = body.nextCursor;
        pages++;
      } while (cursor && pages < 5);

      expect(seen.sort()).toEqual([...ids].sort());
      expect(pages).toBe(2);
    });
  });

  it('the audit chain stays intact', async () => {
    const [chain] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(chain.broken).toBeNull();
  });
});
