import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, Dropdown } from 'react-bootstrap';
import Restore from '@mui/icons-material/RestoreOutlined';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Note, QueryView } from '../../components/Feedback.jsx';
import { Operation, recordPath, RecordName, Time } from '../../components/Lists.jsx';
import { ChangeSummary } from '../../components/Values.jsx';
import { DemoChip, Status } from '../../components/Status.jsx';
import { describeWindow, formatDate, plural, sentence } from '../../utils/format.js';
import { useIdempotencyKey } from '../../utils/idempotency.js';

const ACTIONS = { acknowledge: ['Acknowledge', 'acknowledged'], investigate: ['Mark as investigating', 'investigating'], resolve: ['Resolve', 'resolved'], dismiss: ['Dismiss as expected', 'dismissed'] };

export default function IncidentDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const query = useGet(`/incidents/${id}`);
  const [selected, setSelected] = useState(null);
  const [action, setAction] = useState(null);
  const [note, setNote] = useState('');
  const [restoring, setRestoring] = useState(false);
  const update = useAct(() => api.post(`/incidents/${id}/${action}`, note.trim() ? { note: note.trim() } : {}), { success: 'The incident was updated', onSuccess: () => { setAction(null); setNote(''); } });
  const restoreKey = useIdempotencyKey();
  // The same records asked for again (after an error) reuse the key, so the server returns the first batch.
  const restore = useAct((eventIds) => api.post(`/incidents/${id}/restore`, { eventIds, idempotencyKey: restoreKey.keyFor([id, [...eventIds].sort()]) }), {
    success: (r) => `${plural(r.requested, 'restore')} requested${r.skipped.length ? `. ${r.skipped.length} skipped: ${r.skipped[0].message}` : ''}`,
    onSuccess: (r) => { restoreKey.done(); setRestoring(false); if (r.requested) navigate(`/app/recovery?batchId=${r.batchId}`); },
  });

  return (
    <QueryView query={query} rows={10}>{(i) => {
      const restorable = i.events.filter((e) => e.operation !== 'CREATE');
      const chosen = selected || new Set(restorable.map((e) => e.id));
      const toggle = (eventId) => { const next = new Set(chosen); if (!next.delete(eventId)) next.add(eventId); setSelected(next); };
      const all = restorable.length > 0 && chosen.size === restorable.length;
      const canAct = i.role !== 'viewer';
      return (
        <>
          <PageHead title={i.title} crumbs={[['Incidents', '/app/incidents']]} actions={canAct && (
            <Dropdown align="end"><Dropdown.Toggle variant="outline">Change status</Dropdown.Toggle><Dropdown.Menu>{Object.entries(ACTIONS).filter(([, [, s]]) => s !== i.status).map(([key, [label]]) => <Dropdown.Item as="button" key={key} onClick={() => setAction(key)}>{label}</Dropdown.Item>)}</Dropdown.Menu></Dropdown>
          )}><span className="row-flex"><Status type="incident" value={i.status} /><Status type="severity" value={i.severity} /><DemoChip show={i.isDemo} /></span></PageHead>
          <div className="sections">
            <Panel title="What happened"><div className="panel-body">
              {i.description && <p>{i.description}</p>}
              <dl className="facts mt-3">
                <dt>Incident ID</dt><dd className="mono">{i.id}</dd>
                <dt>Project</dt><dd><Link to={`/app/projects/${i.projectId}`}>{i.projectName}</Link></dd>
                {i.firstEventAt && <><dt>Period</dt><dd>{formatDate(i.firstEventAt)} to {formatDate(i.lastEventAt)}</dd></>}
                {i.actor && <><dt>Person</dt><dd>{i.actor.name || i.actor.id}</dd></>}
                {i.rule && <><dt>Rule</dt><dd>More than {i.rule.threshold}{i.rule.metric === 'percentage' ? '% of' : ''} {i.rule.resource || 'record'}{i.rule.resource ? ' records' : 's'} {i.rule.field ? `with a changed "${i.rule.field}"` : { CREATE: 'created', UPDATE: 'updated', DELETE: 'deleted', ANY: 'changed' }[i.rule.operation]} within {describeWindow(i.rule.windowSeconds)}{i.rule.perActor ? ' by one person' : ''}</dd></>}
                {i.source === 'api' && <><dt>Source</dt><dd>Reported by your application</dd></>}
              </dl>
            </div></Panel>
            <div className="split">
              <Panel title={`Affected records (${i.affectedCount})`} text={i.eventsTruncated ? 'Showing the latest 200 records.' : 'Restoring undoes the latest change of each record.'} actions={restorable.length > 0 && canAct && <Button variant="restore" size="sm" disabled={!chosen.size} onClick={() => setRestoring(true)}><Restore />Restore {chosen.size} selected</Button>}>
                {i.events.length ? (
                  <div className="table-wrap" style={{ maxHeight: 620, overflowY: 'auto' }}><table className="data-table">
                    <thead><tr>{canAct && <th><input type="checkbox" className="form-check-input" aria-label="Select all records" checked={all} onChange={() => setSelected(new Set(all ? [] : restorable.map((e) => e.id)))} /></th>}<th>Record</th><th>Change</th><th>When</th></tr></thead>
                    <tbody>{i.events.map((e) => <tr key={e.id}>{canAct && <td><input type="checkbox" className="form-check-input" aria-label={`Select ${e.resourceLabel || e.resourceId}`} checked={chosen.has(e.id)} disabled={e.operation === 'CREATE'} onChange={() => toggle(e.id)} /></td>}<td><RecordName item={e} to={`/app/events/${e.id}`} />{e.changesInIncident > 1 && <span className="sub"><Link to={recordPath(e)}>{e.changesInIncident} changes in this period</Link></span>}</td><td>{e.operation.endsWith('UPDATE') ? <ChangeSummary event={e} max={2} /> : <Operation value={e.operation} />}</td><td><Time value={e.occurredAt} /></td></tr>)}</tbody>
                  </table></div>
                ) : <div className="panel-body text-muted">No captured changes are linked to this incident.</div>}
              </Panel>
              <div className="sections">
                <Panel title="Suggested next steps"><ol className="list">{i.suggestions.map((s) => <li key={s.text}>{s.text}</li>)}</ol>{i.recoveries.total > 0 && <div className="panel-body"><Note tone={i.recoveries.succeeded === i.recoveries.total ? 'good' : 'info'}>{i.recoveries.succeeded} of {plural(i.recoveries.total, 'restore')} finished. <Link to={`/app/recovery?batchId=${i.recoveries.latestBatchId}`}>Open</Link></Note></div>}</Panel>
                <Panel title="Log"><div className="panel-body"><ol className="track-list">{i.timeline.map((t, n) => <li key={n}><strong style={{ fontWeight: 600 }}>{sentence(t.action)}</strong>{t.note && <div>{t.note}</div>}<span className="when">{formatDate(t.at)}{t.by ? `, ${t.by}` : ''}</span></li>)}</ol></div></Panel>
              </div>
            </div>
          </div>
          <ConfirmDialog show={Boolean(action)} title={action && ACTIONS[action][0]} confirmLabel={action && ACTIONS[action][0]} busy={update.isPending} onClose={() => setAction(null)} onConfirm={() => update.mutate()}>
            <label className="form-label" htmlFor="note">Note (optional)</label><textarea id="note" className="form-control" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
          </ConfirmDialog>
          <ConfirmDialog show={restoring} title={`Restore ${plural(chosen.size, 'record')}`} confirmLabel="Request restores" tone="restore" busy={restore.isPending} onClose={() => setRestoring(false)} onConfirm={() => restore.mutate([...chosen])}>
            {i.rule?.field ? <>Only <strong>{i.rule.field}</strong> will be restored. Other fields stay as they are. </> : null}This creates one request per record. You approve them together on the next page.
          </ConfirmDialog>
        </>
      );
    }}</QueryView>
  );
}
