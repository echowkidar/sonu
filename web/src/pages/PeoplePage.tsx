import * as React from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { EmptyState } from '@/components/EmptyState';
import { PageHeader } from '@/components/PageHeader';
import { StatusBadge } from '@/components/StatusBadge';
import { QueryBoundary } from '@/components/admin/kit';
import { apiGet } from '@/lib/api';
import { OPS } from '@/lib/endpoints';
import type { PeopleList } from '@/lib/types';

export default function PeoplePage() {
  const [search, setSearch] = React.useState('');
  const q = useQuery({ queryKey: ['people'], queryFn: () => apiGet<PeopleList>(OPS.people) });
  const needle = search.trim().toLowerCase();
  return (
    <>
      <PageHeader title="People" description="Open a name to see that person's work and information." />
      <Input className="mb-4 max-w-sm" placeholder="Search name, role or team" aria-label="Search people" value={search} onChange={(e) => setSearch(e.target.value)} />
      <QueryBoundary query={q}>
        {(d) => {
          const shown = d.people.filter((p) => !needle || `${p.fullName} ${p.roleLabel} ${p.workTeams.join(' ')} ${p.discipline ?? ''}`.toLowerCase().includes(needle));
          if (!shown.length) return <EmptyState illustration="search" title="No one matches" description="Try another name, role or team." />;
          return (
            <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {shown.map((p) => (
                <li key={p.id}>
                  <Card className="h-full overflow-hidden">
                    <Link to={`/people/${p.id}`} className="grid h-full content-start gap-2 p-4 hover:bg-muted/50">
                      <span className="text-base font-semibold">{p.fullName}</span>
                      <span className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                        <Badge variant="info">{p.roleLabel}</Badge>{p.discipline}{p.workTeams.length > 0 && <span>{p.workTeams.join(', ')}</span>}
                      </span>
                      <span className="flex flex-wrap gap-2">
                        <StatusBadge tone="neutral">{p.openWorkRequests} open WRs</StatusBadge>
                        <StatusBadge tone="neutral">{p.openJobs} open jobs</StatusBadge>
                        {p.breached > 0 && <StatusBadge tone="danger">{p.breached} past target</StatusBadge>}
                      </span>
                    </Link>
                  </Card>
                </li>
              ))}
            </ul>
          );
        }}
      </QueryBoundary>
    </>
  );
}
