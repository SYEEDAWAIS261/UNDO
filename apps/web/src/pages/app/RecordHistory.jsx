import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Button } from 'react-bootstrap';
import { api } from '../../services/api.js';
import { useGet } from '../../hooks/useApi.js';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { LoadError, Loading, Note, QueryView } from '../../components/Feedback.jsx';
import { ChangeSummary, ChangeTable, Value } from '../../components/Values.jsx';
import { FilterSelect, Operation } from '../../components/Lists.jsx';
import { Status } from '../../components/Status.jsx';
import { formatDate, plural } from '../../utils/format.js';

export default function RecordHistory() {
  const { projectId, resource, resourceId } = useParams();
  const base = `/resources/${encodeURIComponent(resource)}/${encodeURIComponent(resourceId)}`;
  const query = useInfiniteQuery({
    queryKey: [base, 'history', projectId], initialPageParam: undefined,
    queryFn: ({ pageParam }) => api.get(`${base}/history`, { projectId, limit: 30, cursor: pageParam }),
    getNextPageParam: (last) => last.meta.nextCursor || undefined,
  });
  const project = useGet(`/projects/${projectId}`);
  const [range, setRange] = useState({});
  const record = query.data?.pages[0].meta.record;
  const events = query.data?.pages.flatMap((p) => p.data) || [];
  const versions = events.filter((e) => e.version).map((e) => e.version);
  const to = range.to || record?.currentVersion;
  const from = range.from || Math.max(1, (to || 2) - 1);
  const comparison = useGet(`${base}/compare`, { projectId, from, to }, { enabled: versions.length > 1 });

  if (query.isPending) return <Loading rows={10} />;
  if (query.error) return <LoadError error={query.error} onRetry={query.refetch} />;
  const name = record?.label || resourceId;
  const options = versions.map((v) => [String(v), `Version ${v}${v === record.currentVersion ? ' (latest)' : ''}`]);

  return (
    <>
      <PageHead title={name} crumbs={[['Activity', `/app/activity?projectId=${projectId}`], [resource, `/app/activity?projectId=${projectId}&resource=${encodeURIComponent(resource)}`]]}>{plural(record?.currentVersion || 0, 'version')} in {project.data?.name || 'this project'}. Record ID <span className="mono">{resourceId}</span></PageHead>
      <div className="split">
        <Panel title="History">
          <div className="panel-body">
            <ol className="track-list">{events.map((e) => (
              <li key={e.id} className={e.operation === 'RESTORE' ? 'restore' : e.status === 'FAILED' || e.operation.endsWith('DELETE') ? 'bad' : ''}>
                <div className="list-row" style={{ alignItems: 'flex-start' }}>
                  <div>
                    <div className="row-flex"><Link to={`/app/events/${e.id}`} style={{ color: 'inherit' }}><Operation value={e.operation} /></Link>{e.version && <span className="chip">Version {e.version}</span>}{e.status !== 'COMMITTED' && <Status type="event" value={e.status} />}</div>
                    <ChangeSummary event={e} max={5} />
                    <span className="when">{formatDate(e.occurredAt)}{e.actor ? `, ${e.actor.name || e.actor.id}` : ''}</span>
                  </div>
                  <Link className="btn btn-sm btn-outline" to={`/app/events/${e.id}`}>Open</Link>
                </div>
              </li>
            ))}</ol>
            {query.hasNextPage && <Button variant="outline" disabled={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>{query.isFetchingNextPage ? 'Loading…' : 'Show older versions'}</Button>}
          </div>
        </Panel>
        <div className="sections">
          <Panel title="Compare versions">
            <div className="panel-body">
              {versions.length > 1 ? (
                <>
                  <div className="filters">
                    <FilterSelect label="From" value={String(from)} onChange={(v) => setRange({ from: Number(v), to })} options={options.filter(([v]) => Number(v) < to)} />
                    <FilterSelect label="To" value={String(to)} onChange={(v) => setRange({ from: Math.min(from, Number(v) - 1), to: Number(v) })} options={options.filter(([v]) => Number(v) > 1)} />
                  </div>
                  <QueryView query={comparison} rows={3}>{(c) => (
                    <>
                      {!c.toExists && <Note className="mb-2">The record was deleted in version {c.to}.</Note>}
                      {c.changes.length ? <ChangeTable changes={c.changes} beforeLabel={`Version ${c.from}`} afterLabel={`Version ${c.to}`} /> : <p className="text-muted">These versions are identical.</p>}
                    </>
                  )}</QueryView>
                </>
              ) : <p className="text-muted">A comparison needs at least two versions.</p>}
            </div>
          </Panel>
          {record && (
            <Panel title={record.deleted ? 'Last state before deletion' : 'Current state'} text="The last state UNDO knows.">
              <div className="panel-body"><dl className="facts">{Object.entries(record.state).map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd><Value value={v} past={record.deleted} /></dd></div>)}</dl>
                {record.redactedFields.length > 0 && <p className="text-muted mt-3">Excluded from history: {record.redactedFields.join(', ')}</p>}</div>
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}
