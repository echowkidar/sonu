import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runImport } from '../src/ops/index.js';
import { Client, createContractorWithAdmin, makeTestApp, PASSWORD, setupPlatformAdmin, tokenFromOutbox, type TestContext } from './helpers.js';

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');

describe('work request history and person dashboards', () => {
  let ctx: TestContext;
  let admin: Client;
  let other: Client;
  const users: Record<string, { c: Client; id: string }> = {};
  let code: string;

  async function makeUser(key: string, role: string, workTeamIds: string[] = []) {
    const email = `${key}@people.example.com`;
    const r = await admin.post('/api/admin/users', { email, fullName: `Person ${key}`, role, workTeamIds });
    if (r.statusCode !== 201) throw new Error(r.body);
    const c = new Client(ctx.app);
    await c.post('/api/auth/accept-invite', { token: await tokenFromOutbox(ctx.db, email), password: PASSWORD });
    users[key] = { c, id: r.json().user.id as string };
  }

  beforeAll(async () => {
    ctx = await makeTestApp();
    ctx.app.opsClock.today = '2026-11-09';
    const platform = await setupPlatformAdmin(ctx);
    let contractorId: string;
    ({ admin, contractorId } = await createContractorWithAdmin(platform, ctx, 'PPLA', 'admin.ppla@example.com'));
    ({ admin: other } = await createContractorWithAdmin(platform, ctx, 'PPLB', 'admin.pplb@example.com'));
    for (const t of ['TEST-WT-1', 'TEST-WT-2']) await admin.post('/api/admin/work-teams', { code: t });
    const teams = (await admin.get('/api/admin/work-teams')).json().items as { id: string; code: string }[];
    const team = (c: string) => teams.find((t) => t.code === c)!.id;
    await makeUser('manager', 'manager');
    await makeUser('sup', 'supervisor', [team('TEST-WT-1')]);
    await makeUser('tech', 'technician', [team('TEST-WT-1')]);
    await makeUser('tech2', 'technician', [team('TEST-WT-2')]);
    await runImport(ctx.app, { contractorId, buffer: fs.readFileSync(path.join(FIX, 'pending-work-requests.xlsx')), fileName: 'pending-work-requests.xlsx' });
    code = (await ctx.db.query<{ wr_code: string }>(`SELECT wr_code FROM work_request WHERE contractor_id = $1 AND work_team_code = 'TEST-WT-1' ORDER BY wr_code LIMIT 1`, [contractorId])).rows[0]!.wr_code;
    expect((await users.sup!.c.patch(`/api/work-requests/${code}`, { takeOwnership: true })).statusCode).toBe(200);
    expect((await users.sup!.c.post(`/api/work-requests/${code}/assignments`, { assigneeId: users.tech!.id, note: 'Check the unit' })).statusCode).toBe(201);
  }, 120_000);
  afterAll(async () => ctx?.close());

  it('tells the whole story in date order, each step once, with who did it', async () => {
    const r = await users.manager!.c.get(`/api/work-requests/${code}/history`);
    expect(r.statusCode).toBe(200);
    const { entries, progress } = r.json() as { entries: { at: string; title: string; by: string | null; category: string }[]; progress: { state: string }[] };
    const titles = entries.map((e) => e.title);
    expect(titles).toContain('Work requested');
    expect(titles).toContain('Ownership taken');
    expect(titles.filter((t) => t === 'Work request received from Marafiq')).toHaveLength(1);
    expect(titles.filter((t) => t === 'Job assigned to Person tech')).toHaveLength(1);
    expect(entries.find((e) => e.title === 'Ownership taken')!.by).toBe('Person sup');
    const times = entries.map((e) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(progress.filter((p) => p.state === 'current').length).toBeLessThanOrEqual(1);
  });

  it('keeps money and procurement from technicians, and foreign work requests from everyone', async () => {
    const r = await users.tech!.c.get(`/api/work-requests/${code}/history`);
    expect(r.statusCode).toBe(200);
    const cats = (r.json().entries as { category: string }[]).map((e) => e.category);
    for (const c of ['money', 'material', 'lpo']) expect(cats).not.toContain(c);
    expect((await users.tech2!.c.get(`/api/work-requests/${code}/history`)).statusCode).toBe(404);
    expect((await other.get(`/api/work-requests/${code}/history`)).statusCode).toBe(404);
  });

  it('shows each person their own named dashboard', async () => {
    const me = (await users.sup!.c.get('/api/people/me')).json();
    expect(me).toMatchObject({ isMe: true, person: { fullName: 'Person sup', role: 'supervisor' } });
    expect(me.workRequests.map((w: { wrCode: string }) => w.wrCode)).toContain(code);
    const tech = (await users.tech!.c.get('/api/people/me')).json();
    expect(tech.stats.openJobs).toBe(1);
    expect(tech.jobs[0].wrCode).toBe(code);
    expect(tech.workRequests).toEqual([]);
  });

  it('limits who may open whom', async () => {
    const open = async (who: Client, id: string) => (await who.get(`/api/people/${id}`)).statusCode;
    expect(await open(users.manager!.c, users.tech2!.id)).toBe(200);
    expect(await open(users.sup!.c, users.tech!.id)).toBe(200);
    expect(await open(users.sup!.c, users.tech2!.id)).toBe(403);
    expect(await open(users.sup!.c, users.manager!.id)).toBe(403);
    expect(await open(users.tech!.c, users.sup!.id)).toBe(403);
    expect(await open(other, users.sup!.id)).toBe(404);
    const names = ((await users.tech!.c.get('/api/people')).json().people as { fullName: string }[]).map((p) => p.fullName);
    expect(names).toEqual(['Person tech']);
  });
});
