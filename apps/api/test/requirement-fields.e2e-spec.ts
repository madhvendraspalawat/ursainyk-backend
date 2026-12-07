import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { withGlobalScope } from '@ursainyk/db';
import { AuditService } from '../src/modules/audit/audit.service';
import {
  createApp,
  db,
  login,
  otpLogin,
  RUN,
  seedIds,
  teardown,
} from './helpers';

interface RequirementBody {
  id: string;
  orgId?: string;
  status: string;
  headcount: number;
  roleCategory: string | null;
  requiredLanguages: string[];
  minExperienceMonths: number | null;
}

/**
 * What a requirement says about the person it needs, and the events that
 * announce a change to it.
 *
 * Matching compares a requirement's languages and experience with a
 * candidate's, so both sides store the same codes. And every change that did
 * something is announced exactly once, in the transaction that made it.
 */
describe('requirements: matching fields and change events (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let contractor: string;
  let esm: string;
  let reviewer: string;
  let territoryId: string;
  let n = 0;

  const post = (body: object) =>
    request(http)
      .post('/requirements')
      .set('authorization', `Bearer ${contractor}`)
      .send({
        roleTitle: `Fields E2E ${RUN}-${++n}`,
        headcount: 2,
        territoryId,
        ...body,
      });

  const patch = (id: string, body: object) =>
    request(http)
      .patch(`/requirements/${id}`)
      .set('authorization', `Bearer ${contractor}`)
      .send(body);

  const events = (id: string) =>
    db().outbox.findMany({
      where: {
        eventType: { startsWith: 'requirement.' },
        payload: { path: ['requirementId'], equals: id },
      },
      orderBy: { at: 'asc' },
    });

  const audits = (id: string) =>
    db().auditLog.findMany({
      where: { entity: 'Requirement', entityId: id },
      orderBy: { id: 'asc' },
    });

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
    [contractor, esm, reviewer] = await Promise.all([
      login(app, 'contractor@dev.local'),
      login(app, 'esm@dev.local'),
      login(app, 'reviewer@dev.local'),
    ]);
    ({ territoryId } = await seedIds());
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('matching fields', () => {
    it('are stored, with repeated languages removed, and shown to the centre without the employer', async () => {
      const res = await post({
        roleCategory: 'SECURITY_GUARD',
        requiredLanguages: ['kn', 'hi', 'kn'],
        minExperienceMonths: 24,
      }).expect(201);
      const body = res.body as RequirementBody;
      expect(body.roleCategory).toBe('SECURITY_GUARD');
      expect(body.requiredLanguages).toEqual(['kn', 'hi']);
      expect(body.minExperienceMonths).toBe(24);

      const masked = await request(http)
        .get(`/requirements/${body.id}`)
        .set('authorization', `Bearer ${esm}`)
        .expect(200);
      expect(masked.body).toMatchObject({
        roleCategory: 'SECURITY_GUARD',
        requiredLanguages: ['kn', 'hi'],
        minExperienceMonths: 24,
      });
      expect(masked.body).not.toHaveProperty('orgId');
    });

    it('are optional: a requirement without them is as before', async () => {
      const body = (await post({}).expect(201)).body as RequirementBody;
      expect(body.roleCategory).toBeNull();
      expect(body.requiredLanguages).toEqual([]);
      expect(body.minExperienceMonths).toBeNull();
    });

    it.each([
      ['a language outside the list', { requiredLanguages: ['kn', 'tulu'] }],
      [
        'a language name instead of its code',
        { requiredLanguages: ['Kannada'] },
      ],
      [
        'more than five languages',
        { requiredLanguages: ['kn', 'hi', 'en', 'ta', 'te', 'ml'] },
      ],
      ['an unknown role category', { roleCategory: 'ASTRONAUT' }],
      ['experience above 600 months', { minExperienceMonths: 601 }],
      ['negative experience', { minExperienceMonths: -1 }],
    ])('%s is refused', async (_name, body) => {
      await post(body).expect(400);
    });

    it('can be changed and cleared', async () => {
      const { id } = (
        await post({ roleCategory: 'DRIVER', minExperienceMonths: 12 }).expect(
          201,
        )
      ).body as RequirementBody;
      const res = await patch(id, {
        roleCategory: null,
        minExperienceMonths: null,
        requiredLanguages: ['en'],
      }).expect(200);
      expect(res.body).toMatchObject({
        roleCategory: null,
        minExperienceMonths: null,
        requiredLanguages: ['en'],
      });
    });
  });

  describe('change events', () => {
    it('posting announces requirement.created, carrying the id and nothing about the employer', async () => {
      const { id } = (await post({}).expect(201)).body as RequirementBody;
      const rows = await events(id);
      expect(rows.map((e) => e.eventType)).toEqual(['requirement.created']);
      expect(rows[0].payload).toEqual({ requirementId: id });
      expect((await audits(id)).map((a) => a.action)).toEqual([
        'requirement.create',
      ]);
    });

    it('an edit names the fields that changed; an edit that changes nothing writes nothing', async () => {
      const { id } = (await post({}).expect(201)).body as RequirementBody;
      await patch(id, { headcount: 5, requiredLanguages: ['hi'] }).expect(200);
      let rows = await events(id);
      expect(rows.map((e) => e.eventType)).toEqual([
        'requirement.created',
        'requirement.updated',
      ]);
      expect(rows[1].payload).toEqual({
        requirementId: id,
        changed: ['headcount', 'requiredLanguages'],
      });

      await patch(id, { headcount: 5, requiredLanguages: ['hi'] }).expect(200);
      await patch(id, {}).expect(200);
      rows = await events(id);
      expect(rows).toHaveLength(2);
      const trail = await audits(id);
      expect(trail.map((a) => a.action)).toEqual([
        'requirement.create',
        'requirement.update',
      ]);
      expect(trail[1].data).toEqual({
        changed: ['headcount', 'requiredLanguages'],
      });
    });

    it('closing and reopening are announced as such', async () => {
      const { id } = (await post({}).expect(201)).body as RequirementBody;
      await patch(id, { status: 'CLOSED' }).expect(200);
      await patch(id, { status: 'OPEN' }).expect(200);
      expect((await events(id)).map((e) => e.eventType)).toEqual([
        'requirement.created',
        'requirement.closed',
        'requirement.reopened',
      ]);
      expect((await audits(id)).map((a) => a.action)).toEqual([
        'requirement.create',
        'requirement.close',
        'requirement.reopen',
      ]);
    });

    it('two requests closing at once announce it once', async () => {
      const { id } = (await post({}).expect(201)).body as RequirementBody;
      const [a, b] = await Promise.all([
        patch(id, { status: 'CLOSED' }),
        patch(id, { status: 'CLOSED' }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const closed = (await events(id)).filter(
        (e) => e.eventType === 'requirement.closed',
      );
      expect(closed).toHaveLength(1);
    });

    it('a failed audit write rolls the edit and its event back', async () => {
      const { id } = (await post({}).expect(201)).body as RequirementBody;
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await patch(id, { headcount: 9 }).expect(500);
      } finally {
        spy.mockRestore();
      }
      const row = await withGlobalScope(db(), (tx) =>
        tx.requirement.findUniqueOrThrow({ where: { id } }),
      );
      expect(row.headcount).toBe(2);
      expect(await events(id)).toHaveLength(1);
    });
  });

  describe('candidate languages are stored as codes', () => {
    const STORED = ['kn', 'hi', 'tulu'];
    const TYPED = ['Kannada', ' HINDI ', 'kn', 'Tulu'];

    it('at walk-in intake', async () => {
      const res = await request(http)
        .post('/candidates')
        .set('authorization', `Bearer ${esm}`)
        .send({
          phone: `+9191${RUN}01`,
          name: 'Languages E2E 1',
          territoryId,
          languages: TYPED,
        })
        .expect(201);
      expect((res.body as { languages: string[] }).languages).toEqual(STORED);

      // And when the Reviewer corrects them at approval.
      const approved = await request(http)
        .post(`/review/${(res.body as { id: string }).id}/approve`)
        .set('authorization', `Bearer ${reviewer}`)
        .send({ corrections: { languages: ['English', 'kn'] } })
        .expect(201);
      expect((approved.body as { languages: string[] }).languages).toEqual([
        'en',
        'kn',
      ]);
    });

    it('when a candidate edits their own profile', async () => {
      const token = await otpLogin(app, `+9191${RUN}02`);
      const res = await request(http)
        .patch('/candidates/me')
        .set('authorization', `Bearer ${token}`)
        .send({ languages: TYPED })
        .expect(200);
      expect((res.body as { languages: string[] }).languages).toEqual(STORED);
    });
  });

  describe('what the database itself refuses', () => {
    const insert = (data: object) =>
      withGlobalScope(db(), async (tx) => {
        const { orgId } = await seedIds();
        return tx.requirement.create({
          data: { orgId, roleTitle: `DB E2E ${RUN}`, headcount: 1, ...data },
        });
      });

    it('a language code outside the list', async () => {
      await expect(insert({ requiredLanguages: ['xx'] })).rejects.toThrow(
        /Requirement_required_languages_known/,
      );
    });
    it('experience out of range', async () => {
      await expect(insert({ minExperienceMonths: 601 })).rejects.toThrow(
        /Requirement_min_experience_range/,
      );
    });
    it('a role category that is not a code', async () => {
      await expect(insert({ roleCategory: 'security guard' })).rejects.toThrow(
        /Requirement_role_category_shape/,
      );
    });
  });

  it('the audit chain stays intact', async () => {
    const [chain] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(chain.broken).toBeNull();
  });
});
