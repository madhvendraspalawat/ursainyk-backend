import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../src/modules/audit/audit.service';
import { createApp, db, login, seedOtherCentre, teardown } from './helpers';
import { seedUser } from './seed-users';

interface Policy {
  territoryId: string;
  mode: string;
  killSwitch: boolean;
  generating: boolean;
  explorationRate: number;
  holdoutRate: number;
  maxOpenPerCandidate: number;
  version: number;
  code?: string;
}

/**
 * The matcher's switches per territory (ADR-0021).
 *
 * Powers are split: the Super Admin switches a territory on and tunes it,
 * Ops and the Super Admin can stop it at once, the ESM Manager can look.
 * Every change is versioned, recorded with the settings before and after,
 * and audited.
 */
describe('matching policy (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  const tokens: Record<string, string> = {};

  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const territory = async () => (await seedOtherCentre()).territoryId;
  const url = (id: string, tail = '') => `/matching/policy/${id}${tail}`;

  const read = async (id: string, who = 'root') =>
    (await request(http).get(url(id)).set(as(who)).expect(200)).body as Policy;
  const patch = (id: string, body: object, who = 'root') =>
    request(http).patch(url(id)).set(as(who)).send(body);
  const kill = (id: string, who = 'ops', body?: object) =>
    request(http).post(url(id, '/kill')).set(as(who)).send(body);
  const unkill = (id: string, who = 'ops') =>
    request(http).post(url(id, '/unkill')).set(as(who)).send();

  const events = (territoryId: string) =>
    db().matchPolicyEvent.findMany({
      where: { territoryId },
      orderBy: { id: 'asc' },
    });
  const audits = (territoryId: string) =>
    db().auditLog.findMany({
      where: { entity: 'MatchPolicy', entityId: territoryId },
      orderBy: { id: 'asc' },
    });

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
    // Own ESM Manager and Sales user: the auth suite switches two-factor on
    // for the seed manager and changes the seed sales user's password.
    const manager = await seedUser({ roles: ['ESM_MANAGER'] });
    const sales = await seedUser({ roles: ['SALES_BD'] });
    const emails = {
      root: 'root@dev.local',
      ops: 'ops@dev.local',
      manager: manager.email,
      finance: 'finance@dev.local',
      reviewer: 'reviewer@dev.local',
      sales: sales.email,
      esm: 'esm@dev.local',
      contractor: 'contractor@dev.local',
    };
    for (const [who, email] of Object.entries(emails))
      tokens[who] = await login(app, email);
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('a territory nobody has touched', () => {
    it('is off, with the default settings, at version 0', async () => {
      const id = await territory();
      expect(await read(id)).toMatchObject({
        territoryId: id,
        mode: 'OFF',
        killSwitch: false,
        generating: false,
        explorationRate: 0.1,
        holdoutRate: 0.2,
        maxOpenPerCandidate: 3,
        version: 0,
      });
      expect(await events(id)).toEqual([]);
    });

    it('appears in the list', async () => {
      const id = await territory();
      const res = await request(http)
        .get('/matching/policy')
        .set(as('manager'))
        .expect(200);
      const items = (res.body as { items: Policy[] }).items;
      expect(items.find((p) => p.territoryId === id)).toMatchObject({
        mode: 'OFF',
        version: 0,
      });
    });

    it('an unknown territory is not found', async () => {
      const missing = '00000000-0000-4000-8000-000000000000';
      await request(http).get(url(missing)).set(as('root')).expect(404);
      await patch(missing, { expectedVersion: 0, mode: 'RULES' }).expect(404);
      await kill(missing).expect(404);
    });
  });

  describe('who may do what', () => {
    it('only the Super Admin switches a territory on or changes its settings', async () => {
      const id = await territory();
      for (const who of [
        'ops',
        'manager',
        'finance',
        'reviewer',
        'sales',
        'esm',
        'contractor',
      ])
        await patch(id, { expectedVersion: 0, mode: 'RULES' }, who).expect(403);
      expect((await read(id)).version).toBe(0);
      await patch(id, { expectedVersion: 0, mode: 'RULES' }, 'root').expect(
        200,
      );
    });

    it('Ops and the Super Admin can stop it; nobody else', async () => {
      const id = await territory();
      for (const who of [
        'manager',
        'finance',
        'reviewer',
        'sales',
        'esm',
        'contractor',
      ]) {
        await kill(id, who).expect(403);
        await unkill(id, who).expect(403);
      }
      await kill(id, 'ops').expect(200);
      await unkill(id, 'root').expect(200);
    });

    it('Ops, the Super Admin and the ESM Manager can look; centres and contractors cannot', async () => {
      const id = await territory();
      for (const who of ['root', 'ops', 'manager'])
        await request(http).get(url(id)).set(as(who)).expect(200);
      for (const who of ['finance', 'reviewer', 'sales', 'esm', 'contractor']) {
        await request(http).get(url(id)).set(as(who)).expect(403);
        await request(http).get('/matching/policy').set(as(who)).expect(403);
      }
    });
  });

  describe('switching on and tuning', () => {
    it('switching on is recorded with the settings before and after, and audited', async () => {
      const id = await territory();
      const res = await patch(id, { expectedVersion: 0, mode: 'RULES' }).expect(
        200,
      );
      expect(res.body).toMatchObject({
        mode: 'RULES',
        generating: true,
        version: 1,
      });
      const [event] = await events(id);
      expect(event).toMatchObject({ kind: 'ENABLED', actorType: 'user' });
      expect(event.before).toMatchObject({ mode: 'OFF' });
      expect(event.after).toMatchObject({
        mode: 'RULES',
        explorationRate: 0.1,
      });
      const [audit] = await audits(id);
      expect(audit.action).toBe('matching.enabled');
      expect(audit.data).toEqual({ changed: ['mode'] });
      expect(audit.visibility).toBe('ADMIN'); // Ops can see it
    });

    it('settings change one version at a time; a stale version is refused', async () => {
      const id = await territory();
      await patch(id, { expectedVersion: 0, mode: 'RULES' }).expect(200);
      const stale = await patch(id, {
        expectedVersion: 0,
        explorationRate: 0.05,
      }).expect(409);
      expect(stale.body).toMatchObject({
        code: 'POLICY_VERSION_CONFLICT',
        version: 1,
      });
      const ok = await patch(id, {
        expectedVersion: 1,
        explorationRate: 0.05,
        maxOpenPerCandidate: 2,
      }).expect(200);
      expect(ok.body).toMatchObject({
        explorationRate: 0.05,
        maxOpenPerCandidate: 2,
        version: 2,
      });
      expect((await events(id)).map((e) => e.kind)).toEqual([
        'ENABLED',
        'CONFIG_CHANGED',
      ]);
      expect((await audits(id))[1].data).toEqual({
        changed: ['explorationRate', 'maxOpenPerCandidate'],
      });
    });

    it('two edits from the same version: one wins, the other is told to read again', async () => {
      const id = await territory();
      const [a, b] = await Promise.all([
        patch(id, { expectedVersion: 0, mode: 'RULES' }),
        patch(id, { expectedVersion: 0, mode: 'RULES', explorationRate: 0.15 }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect((await read(id)).version).toBe(1);
      expect(await events(id)).toHaveLength(1);
    });

    it('an edit that changes nothing writes nothing', async () => {
      const id = await territory();
      await patch(id, { expectedVersion: 0, mode: 'RULES' }).expect(200);
      const same = await patch(id, {
        expectedVersion: 1,
        mode: 'RULES',
        explorationRate: 0.1,
      }).expect(200);
      expect((same.body as Policy).version).toBe(1);
      expect(await events(id)).toHaveLength(1);
    });

    it('switching off is recorded as such', async () => {
      const id = await territory();
      await patch(id, { expectedVersion: 0, mode: 'RULES' }).expect(200);
      const off = await patch(id, { expectedVersion: 1, mode: 'OFF' }).expect(
        200,
      );
      expect(off.body).toMatchObject({ mode: 'OFF', generating: false });
      expect((await events(id)).map((e) => e.kind)).toEqual([
        'ENABLED',
        'DISABLED',
      ]);
    });

    it.each([
      ['a learned ranker by hand', { mode: 'LEARNED' }],
      ['no exploration at all', { explorationRate: 0 }],
      ['exploration above a fifth', { explorationRate: 0.21 }],
      ['a holdout below a tenth', { holdoutRate: 0.05 }],
      ['no cap on open suggestions', { maxOpenPerCandidate: 0 }],
      ['an unknown setting', { activeModelId: 'x' }],
      ['no version', { expectedVersion: undefined, mode: 'RULES' }],
    ])('%s is refused', async (_name, body) => {
      const id = await territory();
      await patch(id, { expectedVersion: 0, ...body }).expect(400);
      expect((await read(id)).version).toBe(0);
    });

    it('a failed audit write rolls the change back', async () => {
      const id = await territory();
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await patch(id, { expectedVersion: 0, mode: 'RULES' }).expect(500);
      } finally {
        spy.mockRestore();
      }
      expect((await read(id)).mode).toBe('OFF');
      expect(await events(id)).toEqual([]);
    });
  });

  describe('the kill switch', () => {
    it('stops a territory that is on, and lets it run again', async () => {
      const id = await territory();
      await patch(id, { expectedVersion: 0, mode: 'RULES' }).expect(200);
      const stopped = await kill(id, 'ops', {
        note: 'bad suggestions reported',
      }).expect(200);
      expect(stopped.body).toMatchObject({
        mode: 'RULES',
        killSwitch: true,
        generating: false,
      });
      const resumed = await unkill(id, 'ops').expect(200);
      expect(resumed.body).toMatchObject({
        killSwitch: false,
        generating: true,
      });
      const trail = await events(id);
      expect(trail.map((e) => e.kind)).toEqual([
        'ENABLED',
        'KILLED',
        'UNKILLED',
      ]);
      expect(trail[1].note).toBe('bad suggestions reported');
      expect((await audits(id)).map((a) => a.action)).toEqual([
        'matching.enabled',
        'matching.killed',
        'matching.unkilled',
      ]);
    });

    it('saying it twice changes nothing and records nothing more', async () => {
      const id = await territory();
      await kill(id).expect(200);
      const again = await kill(id).expect(200);
      expect((again.body as Policy).killSwitch).toBe(true);
      expect((await events(id)).map((e) => e.kind)).toEqual(['KILLED']);
      await unkill(id).expect(200);
      await unkill(id).expect(200);
      expect(await events(id)).toHaveLength(2);
    });

    it('works on a territory nobody has switched on, and is kept when it later is', async () => {
      const id = await territory();
      await kill(id).expect(200);
      const on = await patch(id, { expectedVersion: 1, mode: 'RULES' }).expect(
        200,
      );
      expect(on.body).toMatchObject({
        mode: 'RULES',
        killSwitch: true,
        generating: false,
      });
    });
  });

  describe('what the database itself refuses', () => {
    const on = async () => {
      const id = await territory();
      await patch(id, { expectedVersion: 0, mode: 'RULES' }).expect(200);
      return id;
    };
    const set = (territoryId: string, data: object) =>
      db().matchPolicyState.update({ where: { territoryId }, data });

    it('exploration below the floor or above the ceiling', async () => {
      const id = await on();
      await expect(set(id, { explorationRate: 0.01 })).rejects.toThrow(
        /MatchPolicyState_exploration_range/,
      );
      await expect(set(id, { explorationRate: 0.5 })).rejects.toThrow(
        /MatchPolicyState_exploration_range/,
      );
    });
    it('a holdout below the floor', async () => {
      const id = await on();
      await expect(set(id, { holdoutRate: 0 })).rejects.toThrow(
        /MatchPolicyState_holdout_range/,
      );
    });
    it('a learned ranker with no model', async () => {
      const id = await on();
      await expect(set(id, { mode: 'LEARNED' })).rejects.toThrow(
        /MatchPolicyState_learned_has_model/,
      );
    });
    it('deleting a territory’s state', async () => {
      const id = await on();
      await expect(
        db().matchPolicyState.delete({ where: { territoryId: id } }),
      ).rejects.toThrow(/never deleted/);
    });
    it('rewriting or deleting history', async () => {
      const id = await on();
      const [event] = await events(id);
      await expect(
        db().matchPolicyEvent.update({
          where: { id: event.id },
          data: { kind: 'DISABLED' },
        }),
      ).rejects.toThrow(/append-only/);
      await expect(
        db().matchPolicyEvent.delete({ where: { id: event.id } }),
      ).rejects.toThrow(/append-only/);
    });
  });

  it('the audit chain stays intact', async () => {
    const [chain] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(chain.broken).toBeNull();
  });
});
