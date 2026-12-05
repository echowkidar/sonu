/**
 * The whole story of one work request: every dated fact SONU holds (Marafiq mirror, SONU actions, jobs, material
 * requests, RFE, LPO, permit, money trail, petty cash, files), merged into one list, plus the stage progress.
 * Built only from stored data; nothing is invented. Visibility follows the module that owns each record.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth/guards.js';
import { CONTRACTOR_ROLES } from '../auth/roles.js';
import { effectiveStage, loadComputeContext, scopeOf, seesMoney, sqlDateOut, stageNo, type Scope, type WrRow } from './context.js';
import { MR_STATUS_LABELS, mrCode, mrVisibleSql, type MrStatus } from './material.js';
import { seesLpo } from './lpo.js';
import { pettyVisibleSql, pcCode, PC_STATUS_LABELS, type PcStatus } from './pettyCash.js';
import { findWr } from './workRequests.js';

export type HistoryCategory = 'request' | 'stage' | 'update' | 'job' | 'material' | 'rfe' | 'lpo' | 'permit' | 'money' | 'cash' | 'file' | 'deadline';

export interface HistoryEntry {
  id: string;
  /** ISO timestamp, or YYYY-MM-DD when dateOnly. */
  at: string;
  dateOnly: boolean;
  category: HistoryCategory;
  title: string;
  detail: string | null;
  by: string | null;
  byId: string | null;
  source: 'marafiq' | 'sonu';
  link: string | null;
}

type Payload = Record<string, unknown>;

const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : v);
const text = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v));
const words = (s: string) => {
  const t = s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._]/g, ' ').trim().toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ') || null;

/** Field names of mirrored changes that carry money; hidden from roles that do not see money. */
const MONEY_FIELD = /cost|amount|price|invoice|^po|^pr[A-Z]|wcc|demand/i;

function changeText(p: Payload, money: boolean): string | null {
  const list = Array.isArray(p.changes) ? (p.changes as { field: string; from: unknown; to: unknown }[]) : [];
  const shown = list.filter((c) => money || !MONEY_FIELD.test(c.field));
  return shown.map((c) => `${words(c.field)}: ${text(c.from)} → ${text(c.to)}`).join(' · ') || null;
}

function describeEvent(type: string, p: Payload, money: boolean, names: Map<string, string>): { category: HistoryCategory; title: string; detail: string | null } {
  const note = typeof p.note === 'string' && p.note ? p.note : null;
  const data = (p.data ?? {}) as Payload;
  const person = (v: unknown) => (typeof v === 'string' && names.get(v)) || 'nobody';
  switch (type) {
    case 'wr.seen': return { category: 'request', title: 'Work request received from Marafiq', detail: data.status ? `Status: ${String(data.status)}` : null };
    case 'wr.changed': return { category: 'update', title: 'Details changed in Marafiq', detail: changeText(p, money) };
    case 'wr.gone': return { category: 'stage', title: 'Left the Marafiq open lists', detail: null };
    case 'wr.left_list': return { category: 'update', title: 'Left a Marafiq list', detail: p.listKey ? words(String(p.listKey)) : null };
    case 'wr.owner_changed': return { category: 'update', title: p.to ? (p.by === 'take_ownership' ? 'Ownership taken' : 'Owner set') : 'Owner removed', detail: `${person(p.from)} → ${person(p.to)}` };
    case 'wr.criterion_set': return { category: 'update', title: 'Criterion set', detail: `${text(p.from)} → ${text(p.to)}` };
    case 'wr.status_set': return { category: 'stage', title: 'Contractor status changed', detail: `${text(p.from)} → ${text(p.to)}` };
    case 'wr.remarks_set': return { category: 'update', title: 'Remarks updated', detail: typeof p.to === 'string' ? p.to : null };
    case 'wr.zero_rfe': return { category: 'cash', title: 'Converted to 0 RFE (local purchase)', detail: join(money && p.amount != null ? `Amount QR ${String(p.amount)}` : null, note) };
    case 'wr.zero_rfe_undone': return { category: 'cash', title: '0 RFE conversion undone', detail: null };
    case 'wr.local_purchase': return { category: 'cash', title: 'Local purchase recorded', detail: join(text(p.item), money && p.amount != null ? `QR ${String(p.amount)}` : null) };
    case 'wr.local_purchase_deleted': return { category: 'cash', title: 'Local purchase deleted', detail: join(text(p.item), money && p.amount != null ? `QR ${String(p.amount)}` : null) };
    case 'wr.tracker_loaded': return { category: 'update', title: 'Loaded from the tracker workbook', detail: note };
    case 'wr.not_owned': return { category: 'deadline', title: 'Nobody had taken ownership', detail: null };
    case 'deadline.warning':
    case 'deadline.breach':
      return { category: 'deadline', title: type === 'deadline.breach' ? 'Deadline breached' : 'Deadline warning', detail: join(p.rule ? words(String(p.rule)) : null, p.dueDate ? `due ${String(p.dueDate)}` : null) };
    case 'rfe.file_prepared': return { category: 'rfe', title: 'RFE Excel file prepared', detail: join(p.fileName ? String(p.fileName) : null, p.lines != null ? `${String(p.lines)} lines` : null) };
    case 'rfe.approved': return { category: 'rfe', title: 'RFE approval seen in Marafiq export', detail: p.to ? `Approved on ${String(p.to)}` : null };
    case 'rfe.returned': return { category: 'rfe', title: 'Estimate returned by QF', detail: p.to ? String(p.to) : null };
    case 'rfe.comment_received': return { category: 'rfe', title: 'QF comment received', detail: data.comments ? String(data.comments) : null };
    case 'ptw.changed': return { category: 'permit', title: data.isNew ? 'Permit to work appeared' : 'Permit to work changed', detail: join(data.status ? String(data.status) : null, changeText(p, money)) };
    case 'ptw.expiring': return { category: 'permit', title: 'Permit to work expiring', detail: null };
    case 'money.changed': return { category: 'money', title: 'PR / PO / invoice updated', detail: changeText(p, money) };
    case 'lpo.released': return { category: 'lpo', title: 'LPO released', detail: note };
    case 'lpo.cancelled': return { category: 'lpo', title: 'LPO cancelled', detail: note };
    default: return { category: 'update', title: words(type), detail: note };
  }
}

export async function historyFor(db: FastifyInstance['db'], scope: Scope, w: WrRow): Promise<HistoryEntry[]> {
  const cid = scope.contractorId;
  const money = seesMoney(scope.user);
  const field = scope.assignedOnly; // technicians: the work itself, no procurement or money records
  const out: HistoryEntry[] = [];
  const add = (e: Partial<HistoryEntry> & Pick<HistoryEntry, 'id' | 'at' | 'category' | 'title' | 'source'>) =>
    out.push({ dateOnly: false, detail: null, by: null, byId: null, link: null, ...e });
  const day = (id: string, at: string | null | undefined, category: HistoryCategory, title: string, detail: string | null = null, by: string | null = null) => {
    if (at) add({ id, at, dateOnly: true, category, title, detail, by, source: 'marafiq' });
  };

  day('wr-requested', w.date_requested, 'request', 'Work requested', join(w.problem_type, w.building_name), scope.assignedOnly ? null : w.requestor_name);
  day('wr-trade', w.date_trade_assigned, 'request', 'Trade assigned', w.work_team_code);
  day('wr-perform', w.date_to_perform, 'request', 'Date to perform');

  const people = await db.query<{ id: string; full_name: string }>('SELECT id, full_name FROM app_user WHERE contractor_id = $1', [cid]);
  const names = new Map(people.rows.map((p) => [p.id, p.full_name]));

  // SONU / Marafiq events. Jobs, material requests and LPOs come from their own history tables below.
  const events = await db.query<{ id: string; type: string; source: 'marafiq' | 'sonu'; payload: Payload | null; at: Date; user_id: string | null }>(
    'SELECT id, type, source, payload, at, user_id FROM wr_event WHERE contractor_id = $1 AND work_request_id = $2 ORDER BY at, id',
    [cid, w.id],
  );
  // Every list a request appears in raises its own "seen" event; the story needs only the first.
  const firstSeen = events.rows.find((e) => e.type === 'wr.seen')?.id;
  const lpoVisible = seesLpo(scope);
  for (const e of events.rows) {
    if (e.type === 'wr.seen' && e.id !== firstSeen) continue;
    if (e.type.startsWith('job.') || e.type.startsWith('mr.') || e.type === 'wr.stage_changed') continue;
    if (e.type.startsWith('lpo.') && (lpoVisible || field)) continue;
    if (field && (e.type.startsWith('rfe.') || e.type === 'money.changed')) continue;
    const d = describeEvent(e.type, e.payload ?? {}, money, names);
    add({ id: `ev-${e.id}`, at: iso(e.at), source: e.source, by: e.user_id ? names.get(e.user_id) ?? null : null, byId: e.user_id, ...d });
  }

  // Stage moves. SONU's own owned/new rows repeat the owner event; first-seen and gone rows repeat wr.seen / wr.gone.
  const stages = await db.query<{ id: string; source: 'marafiq' | 'sonu'; from_stage: string | null; to_stage: string; at: Date }>(
    `SELECT id, source, from_stage, to_stage, at FROM wr_stage_history
      WHERE contractor_id = $1 AND work_request_id = $2 AND source = 'marafiq' AND from_stage IS NOT NULL AND to_stage <> 'gone'`,
    [cid, w.id],
  );
  for (const s of stages.rows) add({ id: `st-${s.id}`, at: iso(s.at), source: s.source, category: 'stage', title: `Stage changed to ${s.to_stage}`, detail: `From ${s.from_stage}` });

  const jobs = await db.query<{ id: string; assignment_id: string; note: string | null; status_to: string | null; at: Date; user_id: string | null; assignee: string; planned: string | null; photos: number }>(
    `SELECT j.id, j.assignment_id, j.note, j.status_to, j.at, j.user_id, ua.full_name AS assignee, to_char(a.planned_date, 'YYYY-MM-DD') AS planned,
            (SELECT count(*)::int FROM attachment t WHERE t.owner_type = 'job_update' AND t.owner_id = j.id) AS photos
       FROM job_update j JOIN assignment a ON a.id = j.assignment_id JOIN app_user ua ON ua.id = a.assignee_id
      WHERE j.contractor_id = $1 AND a.work_request_id = $2`,
    [cid, w.id],
  );
  const jobTitle: Record<string, string> = { assigned: 'Job assigned to', started: 'Job started by', done: 'Job completed by' };
  for (const j of jobs.rows) {
    add({
      id: `job-${j.id}`, at: iso(j.at), source: 'sonu', category: 'job',
      title: `${j.status_to ? jobTitle[j.status_to] : 'Job update from'} ${j.assignee}`,
      detail: join(j.note, j.status_to === 'assigned' && j.planned && `planned ${j.planned}`, j.photos > 0 && `${j.photos} photo(s)`),
      by: j.user_id ? names.get(j.user_id) ?? null : null, byId: j.user_id, link: `/my-jobs/${j.assignment_id}`,
    });
  }

  if (!field) {
    const params: unknown[] = [cid, w.id];
    const vis = mrVisibleSql(scope, params);
    const mr = await db.query<{ id: string; mr_id: string; mr_no: number; from_status: MrStatus | null; to_status: MrStatus; note: string | null; at: Date; user_id: string | null }>(
      `SELECT h.id, m.id AS mr_id, m.mr_no, h.from_status, h.to_status, h.note, h.at, h.user_id
         FROM material_request_history h JOIN material_request m ON m.id = h.material_request_id
        WHERE m.contractor_id = $1 AND m.work_request_id = $2 AND ${vis}`,
      params,
    );
    for (const h of mr.rows) {
      add({
        id: `mr-${h.id}`, at: iso(h.at), source: 'sonu', category: 'material',
        title: h.from_status === null ? `${mrCode(h.mr_no)} raised` : `${mrCode(h.mr_no)}: ${MR_STATUS_LABELS[h.to_status] ?? h.to_status}`,
        detail: h.note, by: h.user_id ? names.get(h.user_id) ?? null : null, byId: h.user_id, link: `/procurement/mr/${h.mr_id}`,
      });
    }

    const rfe = (await db.query<{ submitted_on: string | null; approved_on: string | null; pending_with: string | null; bpa_release_date: string | null; bpa_release_ref: string | null }>(
      `SELECT ${sqlDateOut('submitted_on')} AS submitted_on, ${sqlDateOut('approved_on')} AS approved_on, pending_with,
              ${sqlDateOut('bpa_release_date')} AS bpa_release_date, bpa_release_ref FROM rfe_status WHERE contractor_id = $1 AND wr_code = $2`,
      [cid, w.wr_code],
    )).rows[0];
    day('rfe-submitted', rfe?.submitted_on, 'rfe', 'RFE (estimate) submitted', rfe?.approved_on ? null : rfe?.pending_with ? `Pending with ${rfe.pending_with}` : null);
    day('rfe-approved', rfe?.approved_on, 'rfe', 'RFE (estimate) approved');
    day('rfe-bpa', rfe?.bpa_release_date, 'rfe', 'BPA released', rfe?.bpa_release_ref ?? null);

    const comments = await db.query<{ id: string; text: string | null; by: string | null; on: string | null; answered_at: Date | null; answered_by: string | null }>(
      `SELECT id, text, created_by_name AS by, ${sqlDateOut('created_on')} AS on, answered_in_sonu_at AS answered_at, answered_by
         FROM rfe_comment WHERE contractor_id = $1 AND wr_code = $2`,
      [cid, w.wr_code],
    );
    for (const c of comments.rows) {
      day(`cm-${c.id}`, c.on, 'rfe', 'QF comment', c.text, c.by);
      if (c.answered_at) add({ id: `cma-${c.id}`, at: iso(c.answered_at), source: 'sonu', category: 'rfe', title: 'QF comment answered', detail: c.text, by: c.answered_by ? names.get(c.answered_by) ?? null : null, byId: c.answered_by });
    }
  }

  if (lpoVisible) {
    const lpo = await db.query<{ id: string; lpo_no: string; vendor_name: string; approved_amount: number; action: string; at: Date; user_id: string | null }>(
      `SELECT h.id, l.lpo_no, l.vendor_name, l.approved_amount, h.action, h.at, h.user_id
         FROM lpo_history h JOIN lpo l ON l.id = h.lpo_id WHERE l.contractor_id = $1 AND l.work_request_id = $2`,
      [cid, w.id],
    );
    const label: Record<string, string> = { created: 'released', updated: 'updated', cancelled: 'cancelled', document_added: 'document added', document_removed: 'document removed' };
    for (const h of lpo.rows) {
      add({
        id: `lpo-${h.id}`, at: iso(h.at), source: 'sonu', category: 'lpo', title: `LPO ${h.lpo_no} ${label[h.action] ?? h.action}`,
        detail: join(h.vendor_name, money && h.action === 'created' && `QR ${h.approved_amount}`),
        by: h.user_id ? names.get(h.user_id) ?? null : null, byId: h.user_id, link: '/procurement/lpo',
      });
    }
  }

  if (!field) {
    const params: unknown[] = [cid, w.id];
    const vis = pettyVisibleSql(scope, params);
    const pc = await db.query<{ id: string; claim_id: string; ref_no: number; to_status: PcStatus; note: string | null; at: Date; user_id: string | null }>(
      `SELECT h.id, c.id AS claim_id, c.ref_no, h.to_status, h.note, h.at, h.user_id
         FROM petty_cash_history h JOIN petty_cash_claim c ON c.id = h.claim_id
        WHERE c.contractor_id = $1 AND EXISTS (SELECT 1 FROM petty_cash_line l WHERE l.claim_id = c.id AND l.work_request_id = $2) AND ${vis}`,
      params,
    );
    for (const h of pc.rows) {
      add({
        id: `pc-${h.id}`, at: iso(h.at), source: 'sonu', category: 'cash', title: `Petty cash ${pcCode(h.ref_no)}: ${PC_STATUS_LABELS[h.to_status] ?? h.to_status}`,
        detail: h.note, by: h.user_id ? names.get(h.user_id) ?? null : null, byId: h.user_id, link: `/petty-cash/${h.claim_id}`,
      });
    }
  }

  if (w.ptw_code) {
    const p = (await db.query<{ status: string | null; start: string | null; upto: string | null; issued: string | null }>(
      `SELECT status, ${sqlDateOut('date_start')} AS start, ${sqlDateOut('date_upto')} AS upto, ${sqlDateOut('date_issued')} AS issued
         FROM permit WHERE contractor_id = $1 AND ptw_code = $2`,
      [cid, w.ptw_code],
    )).rows[0];
    day('ptw-issued', p?.issued, 'permit', `Permit ${w.ptw_code} issued`, p?.status ?? null);
    day('ptw-start', p?.start, 'permit', `Permit ${w.ptw_code} starts`);
    day('ptw-upto', p?.upto, 'permit', `Permit ${w.ptw_code} valid until`);
  }

  if (money) {
    const m = (await db.query<{ pr_no: string | null; pr_date: string | null; pr_status: string | null; po_no: string | null; po_date: string | null; po_status: string | null; wcc_no: string | null; wcc_date: string | null; wcc_status: string | null }>(
      `SELECT pr_no, ${sqlDateOut('pr_date')} AS pr_date, pr_status, po_no, ${sqlDateOut('po_date')} AS po_date, po_status,
              wcc_no, ${sqlDateOut('wcc_date')} AS wcc_date, wcc_status FROM money_trail WHERE contractor_id = $1 AND wr_code = $2`,
      [cid, w.wr_code],
    )).rows[0];
    day('money-pr', m?.pr_date, 'money', `PR ${m?.pr_no ?? ''}`.trim(), m?.pr_status ?? null);
    day('money-po', m?.po_date, 'money', `PO ${m?.po_no ?? ''}`.trim(), m?.po_status ?? null);
    day('money-wcc', m?.wcc_date, 'money', `Work completion certificate ${m?.wcc_no ?? ''}`.trim(), m?.wcc_status ?? null);
  }

  // Files on the work request itself (job photos are counted on their job update; other modules own their files).
  const files = await db.query<{ id: string; file_name: string; created_at: Date; uploaded_by: string | null }>(
    `SELECT id, file_name, created_at, uploaded_by FROM attachment WHERE contractor_id = $1 AND work_request_id = $2 AND owner_type = 'work_request'`,
    [cid, w.id],
  );
  for (const f of files.rows) add({ id: `file-${f.id}`, at: iso(f.created_at), source: 'sonu', category: 'file', title: 'File added', detail: f.file_name, by: f.uploaded_by ? names.get(f.uploaded_by) ?? null : null, byId: f.uploaded_by });

  // Oldest first. A date without a time sorts at the start of that day.
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
}

export interface ProgressStep { key: string; label: string; state: 'done' | 'current' | 'upcoming'; note: string | null }

/** The QF stages as a process line: where the request is now. Returns 4 and 7 are shown as notes on their step. */
export function progressFor(w: WrRow, rfe?: { submittedOn?: string | null; approvedOn?: string | null }): ProgressStep[] {
  const status = (w.wr_status ?? '').toLowerCase();
  const closed = /\bclosed\b/.test(status);
  const stage = effectiveStage(w) ?? stageNo(w.descriptive_status);
  const steps = [
    { key: 'requested', label: 'Requested' },
    { key: 'estimate', label: 'Survey and estimate' },
    { key: 'approval', label: 'QF approval' },
    { key: 'approved', label: 'Approved' },
    { key: 'progress', label: 'In progress' },
    { key: 'completed', label: 'Contractor completed' },
    { key: 'closed', label: 'Closed' },
  ];
  const at: Record<number, number> = { 2: 1, 3: 2, 4: 1, 5: 3, 6: 4, 7: 4, 8: 5 };
  // Without a QF stage (only the "WR Dashboard" export carries it) the RFE dates and the Marafiq status place the request.
  const inferred = /completed/.test(status) ? 5 : rfe?.approvedOn ? 3 : rfe?.submittedOn ? 2 : /assigned|progress|issued/.test(status) ? 1 : 0;
  const current = closed ? steps.length : stage !== null && at[stage] !== undefined ? at[stage]! : inferred;
  const note = stage === 4 ? 'Estimate returned by QF' : stage === 7 ? 'Close-out returned by QF' : w.zero_rfe_at && stage === 6 ? '0 RFE: local purchase' : null;
  return steps.map((s, i) => ({ ...s, state: i < current ? 'done' : i === current ? 'current' : 'upcoming', note: i === current ? note : null }));
}

export default async function historyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/work-requests/:code/history', { preHandler: requireRole(...CONTRACTOR_ROLES) }, async (request) => {
    const scope = await scopeOf(app, request);
    const { code } = z.object({ code: z.string().min(1).max(40) }).parse(request.params);
    const w = await findWr(app, scope, code);
    const ctx = await loadComputeContext(app, app.db, scope.contractorId);
    return { wrCode: w.wr_code, today: ctx.today, currentStatus: w.descriptive_status ?? w.wr_status, progress: progressFor(w, ctx.rfeLookup.get(w.wr_code)), entries: await historyFor(app.db, scope, w) };
  });
}
