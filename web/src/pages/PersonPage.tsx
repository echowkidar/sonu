import * as React from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { KpiTile } from '@/components/KpiTile';
import { StatusBadge } from '@/components/StatusBadge';
import { QueryBoundary } from '@/components/admin/kit';
import { apiGet } from '@/lib/api';
import { OPS } from '@/lib/endpoints';
import { formatDateTime } from '@/lib/forms';
import { fmtDate, JOB_STATUS, tdTone } from '@/lib/ops';
import { useSession } from '@/lib/session';
import { canAccess } from '@/nav';
import type { PersonDashboard } from '@/lib/types';

const ACTIVITY: Record<string, string> = {
  'wr.owner_changed': 'Changed the owner', 'wr.criterion_set': 'Set the criterion', 'wr.status_set': 'Changed the status', 'wr.remarks_set': 'Updated remarks',
  'wr.zero_rfe': 'Converted to 0 RFE', 'wr.zero_rfe_undone': 'Undid 0 RFE', 'wr.local_purchase': 'Recorded a local purchase', 'wr.local_purchase_deleted': 'Deleted a local purchase',
  'wr.tracker_loaded': 'Loaded from tracker', 'job.assigned': 'Assigned a job', 'job.started': 'Started a job', 'job.done': 'Completed a job', 'job.update': 'Added a job update',
  'mr.submitted': 'Raised a material request', 'mr.status': 'Moved a material request', 'lpo.released': 'Released an LPO', 'lpo.cancelled': 'Cancelled an LPO', 'rfe.file_prepared': 'Prepared an RFE file',
};

/** A list card that is only shown when there is something in it. */
function Section<T extends { id?: string; wrCode?: string | null }>({ title, items, render, to }: { title: string; items: T[]; render: (item: T) => React.ReactNode; to: (item: T) => string | null }) {
  const { user } = useSession();
  if (items.length === 0) return null;
  return (
    <Card>
      <CardHeader><CardTitle>{title} <span className="text-muted-foreground">({items.length})</span></CardTitle></CardHeader>
      <CardContent>
        <ul className="grid max-h-96 gap-1 overflow-y-auto">
          {items.map((it, i) => {
            const href = to(it);
            const open = href && user && canAccess(user.role, href);
            return (
              <li key={it.id ?? it.wrCode ?? i}>
                {open
                  ? <Link to={href} className="grid min-h-11 gap-1 rounded-lg border p-3 text-sm hover:bg-muted/60">{render(it)}</Link>
                  : <div className="grid gap-1 rounded-lg border p-3 text-sm">{render(it)}</div>}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}

const Line = ({ code, children }: { code: string; children?: React.ReactNode }) => (
  <span className="flex flex-wrap items-center gap-2"><span className="font-mono font-semibold">{code}</span>{children}</span>
);
const Sub = ({ children }: { children: React.ReactNode }) => <span className="line-clamp-2 text-muted-foreground">{children}</span>;

export function PersonView({ data }: { data: PersonDashboard }) {
  const { user } = useSession();
  const p = data.person;
  const s = data.stats;
  const wrPath = (code: string | null) => (code ? `/work-requests/${code}` : null);
  const nothing = !data.workRequests.length && !data.jobs.length && !data.materialRequests.length && !data.lpos.length && !data.pettyCash.length && !data.purchases.length && !data.activity.length;
  return (
    <div className="grid gap-4">
      <Card>
        <CardContent className="flex flex-wrap items-center gap-4 p-4">
          <span className="flex size-14 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xl font-bold text-accent-foreground" aria-hidden>
            {p.fullName.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()}
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-bold leading-tight">{data.isMe ? `Welcome, ${p.fullName}` : p.fullName}</h1>
            <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
              <Badge variant="info">{p.roleLabel}</Badge>
              {p.discipline && <span>{p.discipline}</span>}
              {p.workTeams.length > 0 && <span>Teams: {p.workTeams.join(', ')}</span>}
              {p.reportsTo && <span>Reports to {p.reportsTo}</span>}
              {!p.active && <Badge variant="warning">Not active</Badge>}
            </p>
            <p className="break-words text-sm text-muted-foreground">{[p.email, p.mobile].filter(Boolean).join(' · ')}</p>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <KpiTile label="Open work requests owned" value={s.openWorkRequests} />
        <KpiTile label="Past target date" value={s.breached} tone={s.breached ? 'danger' : 'neutral'} />
        <KpiTile label="Due within 7 days" value={s.dueThisWeek} tone={s.dueThisWeek ? 'warning' : 'neutral'} />
        <KpiTile label="Open jobs" value={s.openJobs} />
        <KpiTile label="Jobs done this month" value={s.jobsDoneThisMonth} tone={s.jobsDoneThisMonth ? 'success' : 'neutral'} />
        <KpiTile label="Open material requests" value={s.openMaterialRequests} />
      </div>

      {nothing && <p className="rounded-lg border p-4 text-sm text-muted-foreground">No work is recorded under {data.isMe ? 'your name' : p.fullName} yet. Work requests appear here after taking ownership or being assigned a job.</p>}

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Section
          title="Work requests owned" items={data.workRequests} to={(w) => wrPath(w.wrCode)}
          render={(w) => (
            <>
              <Line code={w.wrCode}>
                <StatusBadge tone={tdTone(w.tdStatus)}>{w.tdStatus}{w.daysToBreach !== null && w.daysToBreach > 0 ? ` (${w.daysToBreach} days over)` : ''}</StatusBadge>
                {w.contractorStatus && <StatusBadge tone="info">{w.contractorStatus}</StatusBadge>}
              </Line>
              <Sub>{[w.buildingName, w.description].filter(Boolean).join(' · ')}</Sub>
              {w.status && <span className="text-xs text-muted-foreground">{w.status}</span>}
            </>
          )}
        />
        <Section
          title="Jobs" items={data.jobs} to={(j) => `/my-jobs/${j.id}`}
          render={(j) => (
            <>
              <Line code={j.wrCode}><StatusBadge tone={JOB_STATUS[j.status].tone}>{JOB_STATUS[j.status].label}</StatusBadge>{j.plannedDate && <span className="text-xs text-muted-foreground">planned {fmtDate(j.plannedDate)}</span>}</Line>
              <Sub>{[j.buildingName, j.description].filter(Boolean).join(' · ')}</Sub>
              {j.assignedBy && <span className="text-xs text-muted-foreground">Assigned by {j.assignedBy}</span>}
            </>
          )}
        />
        <Section
          title="Material requests" items={data.materialRequests} to={(m) => `/procurement/mr/${m.id}`}
          render={(m) => (
            <>
              <Line code={m.code}><StatusBadge tone="info">{m.statusLabel}</StatusBadge></Line>
              <Sub>{[m.wrCode && `WR ${m.wrCode}`, fmtDate(m.date), m.as === 'requester' ? 'Raised by this person' : 'Handled in procurement'].filter(Boolean).join(' · ')}</Sub>
            </>
          )}
        />
        <Section
          title="LPOs entered" items={data.lpos} to={(l) => wrPath(l.wrCode)}
          render={(l) => (
            <>
              <Line code={l.lpoNo}><StatusBadge tone={l.status === 'cancelled' ? 'danger' : 'success'}>{l.status}</StatusBadge></Line>
              <Sub>{[l.vendorName, `WR ${l.wrCode}`, l.amount !== null && `QR ${l.amount.toLocaleString()}`, fmtDate(l.issueDate)].filter(Boolean).join(' · ')}</Sub>
            </>
          )}
        />
        <Section
          title="Petty cash claims" items={data.pettyCash} to={(c) => `/petty-cash/${c.id}`}
          render={(c) => (
            <>
              <Line code={c.code}><StatusBadge tone="info">{c.statusLabel}</StatusBadge></Line>
              <Sub>{c.month} · QR {c.total.toLocaleString()}</Sub>
            </>
          )}
        />
        <Section
          title="Local purchases" items={data.purchases} to={(x) => wrPath(x.wrCode)}
          render={(x) => (
            <>
              <Line code={`WR ${x.wrCode}`} />
              <Sub>{[x.item, x.amount !== null && `QR ${x.amount.toLocaleString()}`, fmtDate(x.date)].filter(Boolean).join(' · ')}</Sub>
            </>
          )}
        />
        <Section
          title="Recent activity" items={data.activity} to={(a) => wrPath(a.wrCode)}
          render={(a) => (
            <>
              <span className="font-medium">{ACTIVITY[a.type] ?? a.type}</span>
              <Sub>WR {a.wrCode} · {formatDateTime(a.at)}</Sub>
            </>
          )}
        />
        <Section
          title="Team (reports to this person)" items={data.team} to={(m) => (user ? `/people/${m.id}` : null)}
          render={(m) => (
            <>
              <span className="font-medium">{m.fullName}</span>
              <Sub>{[m.roleLabel, m.discipline].filter(Boolean).join(' · ')}</Sub>
            </>
          )}
        />
      </div>
    </div>
  );
}

export default function PersonPage() {
  const { id = 'me' } = useParams();
  const { user } = useSession();
  const q = useQuery({ queryKey: ['person', id], queryFn: () => apiGet<PersonDashboard>(OPS.person(id)) });
  return (
    <>
      {id !== 'me' && user && canAccess(user.role, '/people') && (
        <Button asChild variant="ghost" size="sm" className="mb-2"><Link to="/people"><ArrowLeft className="size-4" aria-hidden /> People</Link></Button>
      )}
      <QueryBoundary query={q}>{(d) => <PersonView data={d} />}</QueryBoundary>
    </>
  );
}
