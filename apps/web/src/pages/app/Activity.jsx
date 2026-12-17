import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import Download from '@mui/icons-material/DownloadOutlined';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { PageHead } from '../../components/Layout.jsx';
import { Empty, QueryView } from '../../components/Feedback.jsx';
import { DataTable, FilterSelect, Operation, ProjectFilter, recordPath, Time, useFilters } from '../../components/Lists.jsx';
import { ChangeSummary } from '../../components/Values.jsx';
import { Status } from '../../components/Status.jsx';
import { formatNumber, plural } from '../../utils/format.js';

const OPERATIONS = [['', 'All changes'], ['CREATE', 'Created'], ['UPDATE,BULK_UPDATE', 'Updated'], ['DELETE,BULK_DELETE', 'Deleted'], ['RESTORE', 'Restored']];
const STATUSES = [['', 'Any status'], ['COMMITTED', 'Committed'], ['PENDING', 'Not confirmed'], ['FAILED', 'Write failed'], ['CANCELLED', 'Cancelled']];

export default function Activity() {
  const [f, set] = useFilters();
  return <ActivityList key={f.q || ''} f={f} set={set} />;
}

function ActivityList({ f, set }) {
  const [search, setSearch] = useState(f.q || '');
  const [cursors, setCursors] = useState([]);
  const filters = { projectId: f.projectId, operation: f.operation, status: f.status, resource: f.resource, actor: f.actor, from: f.from, to: f.to, q: f.q, sort: f.sort };
  const query = useGet('/events', { ...filters, include: 'changes', limit: 25, cursor: cursors.at(-1) }, { keep: true });
  const exportCsv = useAct(() => api.download('/events/export', { ...filters, sort: undefined }), { success: 'The activity report was downloaded' });
  const change = (patch) => { setCursors([]); set(patch); };
  const filtered = Object.values(filters).some(Boolean);

  return (
    <>
      <PageHead title="Activity" actions={<Button variant="outline" disabled={!f.projectId || exportCsv.isPending} title={f.projectId ? undefined : 'Choose one project to export'} onClick={() => exportCsv.mutate()}><Download />Export CSV</Button>}>Every change your applications reported, newest first.</PageHead>
      <div className="filters">
        <form className="grow" onSubmit={(e) => { e.preventDefault(); change({ q: search.trim() }); }}><label>Search<input className="form-control" type="search" placeholder="Record, person, field or event ID" value={search} onChange={(e) => { setSearch(e.target.value); if (!e.target.value) change({ q: '' }); }} /></label></form>
        <ProjectFilter value={f.projectId} onChange={(projectId) => change({ projectId })} />
        <FilterSelect label="Change" value={f.operation} onChange={(operation) => change({ operation })} options={OPERATIONS} />
        <FilterSelect label="Status" value={f.status} onChange={(status) => change({ status })} options={STATUSES} />
        <label>From<input type="date" className="form-control" value={f.from || ''} max={f.to} onChange={(e) => change({ from: e.target.value })} /></label>
        <label>To<input type="date" className="form-control" value={f.to || ''} min={f.from} onChange={(e) => change({ to: e.target.value })} /></label>
        <FilterSelect label="Order" value={f.sort} onChange={(sort) => change({ sort })} options={[['', 'Newest first'], ['asc', 'Oldest first']]} />
        {filtered && <Button variant="outline" onClick={() => { setSearch(''); change({ ...Object.fromEntries(Object.keys(filters).map((k) => [k, ''])) }); }}>Clear</Button>}
      </div>
      {(f.resource || f.actor) && <p className="mb-3 text-muted">{f.resource && <>Resource: <strong>{f.resource}</strong> </>}{f.actor && <>Person: <strong>{f.actor}</strong></>}</p>}
      <div className="panel">
        <QueryView query={query} rows={10} empty={filtered
          ? <Empty title="No changes match these filters">Try a longer period or fewer filters.</Empty>
          : <Empty title="No changes yet" actions={<Link className="btn btn-primary" to="/docs/getting-started">Connect an application</Link>}>Changes appear here as soon as a connected application reports them.</Empty>}>
          {(events, meta) => (
            <>
              <DataTable caption="Captured changes" rows={events} columns={[
                { label: 'Record', render: (e) => <><Link to={`/app/events/${e.id}`}>{e.resourceLabel || e.resourceId}</Link><span className="sub"><Link to={recordPath(e)} style={{ color: 'inherit', fontWeight: 400 }}>{e.resource} history</Link>{!f.projectId && <> in {e.projectName}</>}</span></> },
                { label: 'Change', render: (e) => <><Operation value={e.operation} />{e.source === 'observed' && <span className="sub">Outside UNDO</span>}</> },
                { label: 'What changed', render: (e) => <ChangeSummary event={e} /> },
                { label: 'By', render: (e) => (e.actor ? <button type="button" className="btn btn-link p-0" style={{ color: 'inherit', fontWeight: 400 }} title="Show changes by this person" onClick={() => change({ actor: e.actor.id })}>{e.actor.name || e.actor.id}</button> : <span className="text-muted">Not given</span>) },
                { label: 'When', render: (e) => <Time value={e.occurredAt} /> },
                { label: 'Status', render: (e) => <Status type="event" value={e.status} /> },
              ]} />
              <div className="table-foot">
                <span>{meta.totalIsCapped ? `More than ${formatNumber(meta.total)} changes` : plural(meta.total, 'change')}</span>
                <div className="row-flex">
                  <Button size="sm" variant="outline" disabled={!cursors.length} onClick={() => setCursors(cursors.slice(0, -1))}>Previous</Button>
                  <Button size="sm" variant="outline" disabled={!meta.nextCursor || query.isPlaceholderData} onClick={() => setCursors([...cursors, meta.nextCursor])}>Next</Button>
                </div>
              </div>
            </>
          )}
        </QueryView>
      </div>
    </>
  );
}
