/**
 * Person dashboards: one page per named user with their own work requests, jobs, material requests, LPOs,
 * petty cash claims, local purchases and recent activity.
 *
 * Who may open whom: everybody themselves; coordinator / manager / contractor admin anyone of their company;
 * supervisor and foreman the field staff who report to them or share a work team. Everything listed is further
 * limited to what the VIEWER may see, so a person page never widens anybody's access.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth/guards.js';
import { CONTRACTOR_ROLES, ROLE_LABELS, type ContractorRole } from '../auth/roles.js';
import { AppError, notFound } from '../errors.js';
import { effectiveStage, loadComputeContext, scopeOf, seesMoney, type Scope, type WrRow } from './context.js';
import { MR_STATUS_LABELS, mrCode, mrVisibleSql, type MrStatus } from './material.js';
import { seesLpo } from './lpo.js';
import { pcCode, PC_STATUS_LABELS, pettyVisibleSql, type PcStatus } from './pettyCash.js';
import { loadWrs, wrView } from './workRequests.js';

const ANYONE: readonly string[] = ['coordinator', 'manager', 'contractor_admin'];
/** Whom a team lead may open. */
const LEADS: Record<string, readonly string[]> = { supervisor: ['foreman', 'technician'], foreman: ['technician'] };
const LIMIT = 100;

interface PersonRow {
  id: string; full_name: string; role: ContractorRole; status: string; email: string; mobile: string | null; discipline: string | null;
  reports_to: string | null; reports_to_name: string | null; teams: string[];
}

const PERSON_SELECT = `
  SELECT u.id, u.full_name, u.role, u.status, u.email, u.mobile, u.discipline, u.reports_to, m.full_name AS reports_to_name,
         COALESCE((SELECT array_agg(t.code ORDER BY t.code) FROM user_work_team ut JOIN work_team t ON t.id = ut.work_team_id WHERE ut.user_id = u.id), '{}') AS teams
    FROM app_user u LEFT JOIN app_user m ON m.id = u.reports_to`;

function mayOpen(scope: Scope, p: PersonRow): boolean {
  const me = scope.user;
  if (p.id === me.id || ANYONE.includes(me.role)) return true;
  if (!LEADS[me.role]?.includes(p.role)) return false;
  return p.reports_to === me.id || p.teams.some((t) => scope.teams?.includes(t.toLowerCase()));
}

const personView = (p: PersonRow) => ({
  id: p.id, fullName: p.full_name, role: p.role, roleLabel: ROLE_LABELS[p.role] ?? p.role, active: p.status === 'active',
  email: p.email, mobile: p.mobile, discipline: p.discipline, reportsTo: p.reports_to_name, workTeams: p.teams,
});

/** "Days to Breach" of the tracker: today minus target (positive = overdue, negative = days left); null when there is none. */
const daysPast = (v: { computed: { daysToBreach: unknown } }) => (typeof v.computed.daysToBreach === 'number' ? v.computed.daysToBreach : null);

const isOpenWr = (w: WrRow) => !/completed|closed|cancel|reject/i.test(w.wr_status ?? '') && effectiveStage(w) !== 8;

export default async function peopleRoutes(app: FastifyInstance): Promise<void> {
  const contractorUsers = { preHandler: requireRole(...CONTRACTOR_ROLES) };

  // ───── directory: the people this user may open, with headline counts ─────
  app.get('/api/people', contractorUsers, async (request) => {
    const scope = await scopeOf(app, request);
    const cid = scope.contractorId;
    const all = (await app.db.query<PersonRow>(`${PERSON_SELECT} WHERE u.contractor_id = $1 AND u.status = 'active' ORDER BY u.full_name`, [cid])).rows;
    const visible = all.filter((p) => mayOpen(scope, p));
    const ctx = await loadComputeContext(app, app.db, cid);
    const rows = await loadWrs(app.db, scope);
    const owned = new Map<string, { open: number; breached: number }>();
    for (const w of rows) {
      if (!w.owner_id || !isOpenWr(w)) continue;
      const c = owned.get(w.owner_id) ?? { open: 0, breached: 0 };
      c.open++;
      if (wrView(w, ctx, scope.user).computed.tdStatus === 'Breached') c.breached++;
      owned.set(w.owner_id, c);
    }
    const jobs = await app.db.query<{ assignee_id: string; n: number }>(
      `SELECT assignee_id, count(*)::int AS n FROM assignment WHERE contractor_id = $1 AND status <> 'done' AND work_request_id = ANY($2::uuid[]) GROUP BY assignee_id`,
      [cid, rows.map((r) => r.id)],
    );
    const openJobs = new Map(jobs.rows.map((r) => [r.assignee_id, r.n]));
    return {
      people: visible.map((p) => ({ ...personView(p), openWorkRequests: owned.get(p.id)?.open ?? 0, breached: owned.get(p.id)?.breached ?? 0, openJobs: openJobs.get(p.id) ?? 0 })),
    };
  });

  // ───── one person ("me" = the signed-in user) ─────
  app.get('/api/people/:id', contractorUsers, async (request) => {
    const scope = await scopeOf(app, request);
    const cid = scope.contractorId;
    const raw = z.object({ id: z.union([z.literal('me'), z.string().uuid()]) }).parse(request.params).id;
    const id = raw === 'me' ? scope.user.id : raw;
    const p = (await app.db.query<PersonRow>(`${PERSON_SELECT} WHERE u.id = $1 AND u.contractor_id = $2`, [id, cid])).rows[0];
    if (!p) throw notFound('Person not found.');
    if (!mayOpen(scope, p)) throw new AppError(403, 'forbidden', "You may not open this person's dashboard.");

    const ctx = await loadComputeContext(app, app.db, cid);
    const rows = await loadWrs(app.db, scope, { includeGone: true });
    const visibleIds = rows.map((r) => r.id);
    const money = seesMoney(scope.user);
    const field = scope.assignedOnly;

    const mine = rows.filter((w) => w.owner_id === id && !w.gone_at).map((w) => ({ w, v: wrView(w, ctx, scope.user) }));
    const open = mine.filter((x) => isOpenWr(x.w));
    const workRequests = [...open]
      .sort((a, b) => (daysPast(b.v) ?? -1e9) - (daysPast(a.v) ?? -1e9))
      .slice(0, LIMIT)
      .map(({ w, v }) => ({
        wrCode: w.wr_code, buildingName: w.building_name, description: (w.description ?? '').slice(0, 160), status: w.descriptive_status ?? w.wr_status,
        contractorStatus: w.contractor_status, tdStatus: v.computed.tdStatus, daysToBreach: daysPast(v),
      }));

    const jobs = (await app.db.query<{ id: string; status: string; planned: string | null; done_month: string | null; wr_code: string; building_name: string | null; description: string | null; assigned_by: string | null }>(
      `SELECT a.id, a.status, to_char(a.planned_date, 'YYYY-MM-DD') AS planned, to_char(a.done_at AT TIME ZONE $4, 'YYYY-MM') AS done_month, w.wr_code, w.building_name, w.description, ub.full_name AS assigned_by
         FROM assignment a JOIN work_request w ON w.id = a.work_request_id LEFT JOIN app_user ub ON ub.id = a.assigned_by
        WHERE a.contractor_id = $1 AND a.assignee_id = $2 AND a.work_request_id = ANY($3::uuid[])
        ORDER BY (a.status = 'done'), a.planned_date NULLS LAST, a.created_at DESC`,
      [cid, id, visibleIds, ctx.timeZone],
    )).rows;

    let materialRequests: unknown[] = [];
    let pettyCash: unknown[] = [];
    if (!field) {
      const params: unknown[] = [cid, id];
      const vis = mrVisibleSql(scope, params);
      materialRequests = (await app.db.query<{ id: string; mr_no: number; status: MrStatus; date_requested: string; wr_code: string | null; requested_by: string | null }>(
        `SELECT m.id, m.mr_no, m.status, to_char(m.date_requested, 'YYYY-MM-DD') AS date_requested, w.wr_code, m.requested_by
           FROM material_request m LEFT JOIN work_request w ON w.id = m.work_request_id
          WHERE m.contractor_id = $1 AND (m.requested_by = $2 OR m.assigned_to = $2) AND ${vis} ORDER BY m.mr_no DESC LIMIT ${LIMIT}`,
        params,
      )).rows.map((m) => ({ id: m.id, code: mrCode(m.mr_no), status: m.status, statusLabel: MR_STATUS_LABELS[m.status], date: m.date_requested, wrCode: m.wr_code, as: m.requested_by === id ? 'requester' : 'procurement' }));

      const pp: unknown[] = [cid, id];
      const pv = pettyVisibleSql(scope, pp);
      pettyCash = (await app.db.query<{ id: string; ref_no: number; status: PcStatus; month: string; total_amount: number }>(
        `SELECT c.id, c.ref_no, c.status, c.month, c.total_amount FROM petty_cash_claim c
          WHERE c.contractor_id = $1 AND c.prepared_by = $2 AND ${pv} ORDER BY c.ref_no DESC LIMIT ${LIMIT}`,
        pp,
      )).rows.map((c) => ({ id: c.id, code: pcCode(c.ref_no), status: c.status, statusLabel: PC_STATUS_LABELS[c.status], month: c.month, total: Number(c.total_amount) }));
    }

    const lpos = seesLpo(scope)
      ? (await app.db.query<{ id: string; lpo_no: string; vendor_name: string; approved_amount: number; status: string; issue_date: string; wr_code: string }>(
          `SELECT id, lpo_no, vendor_name, approved_amount, status, to_char(issue_date, 'YYYY-MM-DD') AS issue_date, wr_code
             FROM lpo WHERE contractor_id = $1 AND created_by = $2 AND work_request_id = ANY($3::uuid[]) ORDER BY issue_date DESC LIMIT ${LIMIT}`,
          [cid, id, visibleIds],
        )).rows.map((l) => ({ id: l.id, lpoNo: l.lpo_no, vendorName: l.vendor_name, amount: money ? Number(l.approved_amount) : null, status: l.status, issueDate: l.issue_date, wrCode: l.wr_code }))
      : [];

    const purchases = field
      ? []
      : (await app.db.query<{ id: string; item: string; amount: number; purchased_on: string; wr_code: string }>(
          `SELECT p.id, p.item, p.amount, to_char(p.purchased_on, 'YYYY-MM-DD') AS purchased_on, w.wr_code
             FROM local_purchase p JOIN work_request w ON w.id = p.work_request_id
            WHERE p.contractor_id = $1 AND p.created_by = $2 AND p.work_request_id = ANY($3::uuid[]) ORDER BY p.purchased_on DESC LIMIT ${LIMIT}`,
          [cid, id, visibleIds],
        )).rows.map((x) => ({ id: x.id, item: x.item, amount: money ? Number(x.amount) : null, date: x.purchased_on, wrCode: x.wr_code }));

    // What this person did lately, on work requests the viewer can see. Technicians get no procurement or money events.
    const activity = (await app.db.query<{ id: string; type: string; at: Date; wr_code: string }>(
      `SELECT e.id, e.type, e.at, w.wr_code FROM wr_event e JOIN work_request w ON w.id = e.work_request_id
        WHERE e.contractor_id = $1 AND e.user_id = $2 AND e.work_request_id = ANY($3::uuid[])
          ${field ? "AND (e.type LIKE 'job.%' OR e.type LIKE 'wr.%') AND e.type NOT LIKE 'wr.%purchase%' AND e.type NOT LIKE 'wr.zero%'" : ''}
        ORDER BY e.at DESC LIMIT 30`,
      [cid, id, visibleIds],
    )).rows.map((e) => ({ id: e.id, type: e.type, at: e.at, wrCode: e.wr_code }));

    const team = (await app.db.query<PersonRow>(`${PERSON_SELECT} WHERE u.contractor_id = $1 AND u.reports_to = $2 AND u.status = 'active' ORDER BY u.full_name`, [cid, id])).rows
      .filter((m) => mayOpen(scope, m))
      .map(personView);

    const month = ctx.today.slice(0, 7);
    return {
      today: ctx.today,
      isMe: id === scope.user.id,
      person: personView(p),
      stats: {
        openWorkRequests: open.length,
        breached: open.filter((x) => x.v.computed.tdStatus === 'Breached').length,
        dueThisWeek: open.filter((x) => { const d = daysPast(x.v); return d !== null && d <= 0 && d >= -7; }).length,
        openJobs: jobs.filter((j) => j.status !== 'done').length,
        jobsDoneThisMonth: jobs.filter((j) => j.done_month === month).length,
        openMaterialRequests: (materialRequests as { status: string }[]).filter((m) => !['delivered', 'closed', 'rejected', 'cancelled'].includes(m.status)).length,
      },
      workRequests,
      jobs: jobs.slice(0, LIMIT).map((j) => ({ id: j.id, status: j.status, plannedDate: j.planned, wrCode: j.wr_code, buildingName: j.building_name, description: (j.description ?? '').slice(0, 160), assignedBy: j.assigned_by })),
      materialRequests,
      lpos,
      pettyCash,
      purchases,
      activity,
      team,
    };
  });
}
