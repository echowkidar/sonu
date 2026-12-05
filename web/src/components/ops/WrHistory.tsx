import * as React from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/admin/kit';
import { apiGet } from '@/lib/api';
import { OPS } from '@/lib/endpoints';
import { formatDateTime } from '@/lib/forms';
import { fmtDate } from '@/lib/ops';
import { useSession } from '@/lib/session';
import { cn } from '@/lib/utils';
import { canAccess } from '@/nav';
import type { HistoryCategory, ProgressStep, WrHistoryData, WrHistoryEntry } from '@/lib/types';

const CATEGORY: Record<HistoryCategory, string> = {
  request: 'Request', stage: 'Stage', update: 'Updates', job: 'Jobs', material: 'Materials', rfe: 'RFE',
  lpo: 'LPO', permit: 'Permit', money: 'PR / PO / invoice', cash: 'Petty cash', file: 'Files', deadline: 'Deadlines',
};

export function ProgressLine({ steps }: { steps: ProgressStep[] }) {
  return (
    <ol className="flex flex-wrap gap-2" aria-label="Process stages">
      {steps.map((s, i) => (
        <li
          key={s.key}
          aria-current={s.state === 'current' ? 'step' : undefined}
          className={cn(
            'flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm',
            s.state === 'done' && 'border-success text-foreground',
            s.state === 'current' && 'border-primary bg-primary-soft font-semibold text-accent-foreground',
            s.state === 'upcoming' && 'text-muted-foreground',
          )}
        >
          <span className={cn('flex size-5 items-center justify-center rounded-full text-xs', s.state === 'done' ? 'bg-success text-background' : 'bg-muted')}>
            {s.state === 'done' ? <Check className="size-3.5" aria-hidden /> : i + 1}
          </span>
          <span>{s.label}{s.note ? ` — ${s.note}` : ''}</span>
          <span className="sr-only">({s.state === 'done' ? 'done' : s.state === 'current' ? 'current step' : 'upcoming'})</span>
        </li>
      ))}
    </ol>
  );
}

function Entry({ e, peopleLinks }: { e: WrHistoryEntry; peopleLinks: boolean }) {
  const { user } = useSession();
  const link = e.link && user && canAccess(user.role, e.link) ? e.link : null;
  return (
    <li className="relative border-s-2 pb-4 ps-4 last:pb-0">
      <span className={cn('absolute -start-[7px] top-1.5 size-3 rounded-full', e.source === 'sonu' ? 'bg-primary' : 'bg-muted-foreground')} aria-hidden />
      <p className="text-xs text-muted-foreground">{e.dateOnly ? fmtDate(e.at) : formatDateTime(e.at)}</p>
      <p className="font-medium leading-snug">{e.title}</p>
      {e.detail && <p className="break-words text-sm text-muted-foreground">{e.detail}</p>}
      <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant={e.source === 'sonu' ? 'default' : 'neutral'} data-testid="event-source">{e.source === 'sonu' ? 'SONU' : 'Marafiq'}</Badge>
        <Badge variant="neutral">{CATEGORY[e.category] ?? e.category}</Badge>
        {e.by && (e.byId && (peopleLinks || e.byId === user?.id)
          ? <Link to={`/people/${e.byId}`} className="font-medium text-primary hover:underline">{e.by}</Link>
          : <span>{e.by}</span>)}
        {link && <Link to={link} className="font-medium text-primary hover:underline">Open record</Link>}
      </p>
    </li>
  );
}

/** The whole process of one work request: where it is now and everything that happened, with who did it. */
export function WrHistory({ code }: { code: string }) {
  const { user } = useSession();
  const [filter, setFilter] = React.useState<HistoryCategory | 'all'>('all');
  const [newestFirst, setNewestFirst] = React.useState(false);
  const q = useQuery({ queryKey: ['wr', code, 'history'], queryFn: () => apiGet<WrHistoryData>(OPS.workRequestHistory(code)) });
  const entries = q.data?.entries ?? [];
  const present = [...new Set(entries.map((e) => e.category))];
  const shown = entries.filter((e) => filter === 'all' || e.category === filter);
  if (newestFirst) shown.reverse();
  // Only team leads and office roles open other people; the server checks each person again.
  const peopleLinks = Boolean(user && ['contractor_admin', 'manager', 'coordinator'].includes(user.role));

  return (
    <Card>
      <CardHeader><CardTitle>Full process history</CardTitle></CardHeader>
      <CardContent className="grid gap-4">
        {q.isPending ? <Skeleton className="h-40" aria-label="Loading history" /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : (
          <>
            {q.data.progress && <ProgressLine steps={q.data.progress} />}
            {q.data.currentStatus && <p className="text-sm">Current status: <strong>{q.data.currentStatus}</strong></p>}
            {entries.length === 0 ? <p className="text-sm text-muted-foreground">No events yet.</p> : (
              <>
                <div className="flex flex-wrap gap-2" role="group" aria-label="Filter history">
                  <Button size="sm" variant={filter === 'all' ? 'default' : 'outline'} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All ({entries.length})</Button>
                  {present.map((c) => (
                    <Button key={c} size="sm" variant={filter === c ? 'default' : 'outline'} aria-pressed={filter === c} onClick={() => setFilter(c)}>
                      {CATEGORY[c] ?? c} ({entries.filter((e) => e.category === c).length})
                    </Button>
                  ))}
                  <Button size="sm" variant="ghost" onClick={() => setNewestFirst((v) => !v)}>{newestFirst ? 'Newest first' : 'Oldest first'}</Button>
                </div>
                <ol>{shown.map((e) => <Entry key={e.id} e={e} peopleLinks={peopleLinks} />)}</ol>
              </>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
