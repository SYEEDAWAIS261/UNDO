import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Note, QueryView } from '../../components/Feedback.jsx';
import { recordPath } from '../../components/Lists.jsx';
import { Value } from '../../components/Values.jsx';
import { DemoChip, recoveryStatusLabel, Status } from '../../components/Status.jsx';
import { approvalLabel, formatDate, plural } from '../../utils/format.js';
import { useStepUp } from '../../components/TwoFactor.jsx';

const ACTIVE = ['PENDING_APPROVAL', 'QUEUED', 'EXECUTING'];

function Outcome({ r }) {
  const again = <Link to={`/app/recovery/new?eventId=${r.eventId}${r.mode === 'record' ? `&mode=record&target=${r.target}` : ''}`}>Open a new preview</Link>;
  switch (r.status) {
    case 'SUCCEEDED': return r.skippedFields?.length
      ? <Note tone="warn"><strong>Restored with skipped fields.</strong> This was not a complete restore: your application calculates {plural(r.skippedFields.length, 'field')} instead of storing {r.skippedFields.length === 1 ? 'it' : 'them'}, so {r.skippedFields.length === 1 ? 'it was' : 'they were'} not written. Everything else was written and verified. <Link to={`/app/events/${r.resultEventId}`}>See the new history entry</Link></Note>
      : <Note tone="good">Your application wrote {r.mode === 'recreate' ? 'the record' : plural(r.fields.length, 'field')} and UNDO verified the result. <Link to={`/app/events/${r.resultEventId}`}>See the new history entry</Link></Note>;
    case 'CONFLICT': return <Note tone="warn"><strong>Nothing was written.</strong> {r.error.message}. {again}</Note>;
    case 'FAILED': return <Note tone="bad">{r.error.message}. {again}</Note>;
    case 'QUEUED': return <Note>Approved. Waiting for your application to pick it up.</Note>;
    case 'EXECUTING': return <Note>Your application is writing the values now.</Note>;
    case 'EXPIRED': case 'CANCELLED': return <Note>{r.status === 'EXPIRED' ? 'Nobody approved this in time.' : 'This restore was cancelled.'} Nothing was written. {again}</Note>;
    default: return null;
  }
}

export default function RestoreResult() {
  const { id } = useParams();
  const query = useGet(`/recovery/requests/${id}`, {}, { refetchInterval: (q) => (ACTIVE.includes(q.state.data?.data.status) ? 1000 : false) });
  const [dialog, setDialog] = useState(null);
  const done = { onSuccess: () => setDialog(null) };
  const stepUp = useStepUp();
  // `info` is the request's stepUp description: a code is asked first when the project needs one.
  const approve = useAct((info) => stepUp.run(() => api.post(`/recovery/requests/${id}/approve`), { stepUp: info }), { success: (r) => (r.status === 'CONFLICT' ? null : 'The restore was approved'), ...done });
  const cancel = useAct(() => api.post(`/recovery/requests/${id}/cancel`), { success: 'The restore was cancelled', ...done });

  return (
    <QueryView query={query} rows={8}>{(r) => {
      const name = r.resourceLabel || r.resourceId;
      const allowedToApprove = r.approval === 'member' ? r.role !== 'viewer' : r.role === 'owner' && !(r.approval === 'two_person' && r.requestedByYou);
      // The project asks approvers for an authenticator code, and this person has no authenticator app.
      const needsTwoFactor = allowedToApprove && r.stepUp?.required && !r.stepUp.twoFactorEnabled;
      const mayApprove = allowedToApprove && !needsTwoFactor;
      const waiting = r.status === 'PENDING_APPROVAL';
      const live = r.conflict?.current || {};
      return (
        <>
          <PageHead title={`Restore of ${name}`} crumbs={[['Recovery', '/app/recovery'], ...(r.batchId ? [['Group', `/app/recovery?batchId=${r.batchId}`]] : [])]}
            actions={<>
              {waiting && mayApprove && <Button variant="restore" onClick={() => setDialog('approve')}>Approve and restore</Button>}
              {['PENDING_APPROVAL', 'QUEUED'].includes(r.status) && r.role !== 'viewer' && <Button variant="outline" onClick={() => setDialog('cancel')}>Cancel restore</Button>}
              {!ACTIVE.includes(r.status) && <Link className="btn btn-outline" to={recordPath(r)}>Open record history</Link>}
            </>}><span className="row-flex"><Status type="recovery" value={r.status} /><DemoChip show={r.isDemo} /></span></PageHead>
          <div className="sections">
            <div role="status" aria-live="polite"><Outcome r={r} /></div>
            {r.skippedFields?.length > 0 && <Panel title="Skipped fields"><div className="panel-body">
              <p>Not written, because your application calculates these fields instead of storing them.</p>
              <ul className="mb-0">{r.skippedFields.map((f) => <li key={f.field}><code>{f.field}</code></li>)}</ul>
              {r.notices?.includes('CALCULATED_FIELD_STORED') && <p className="mt-2 mb-0">One of them is stored in your database anyway. UNDO did not change it.</p>}
            </div></Panel>}
            {r.verification?.some((v) => v.by === 'application') && <Note>Some values are kept private by your application. It checked them itself and reported that they are correct; UNDO did not see them. Verified by your application: {r.verification.filter((v) => v.by === 'application').map((v) => v.field).join(', ')}.</Note>}
            {waiting && needsTwoFactor && <Note tone="warn">This project asks approvers for a code from their authenticator app. <Link to="/app/security">Turn on two-factor authentication</Link> to approve, or ask another approver.</Note>}
            {waiting && !mayApprove && !needsTwoFactor && <Note>Waiting for approval. Who can approve: {approvalLabel(r.approval).toLowerCase()}.</Note>}
            <div className="split">
              <Panel title={r.mode === 'recreate' ? 'Values of the record' : 'Values'}>
                <div className="panel-body"><div className="table-wrap"><table className="changes">
                  <thead><tr><th scope="col">Field</th>{r.mode !== 'recreate' && <th scope="col">{r.status === 'SUCCEEDED' ? 'Was' : 'Expected now'}</th>}{r.conflict && <th scope="col">Found</th>}<th scope="col">{r.status === 'SUCCEEDED' ? 'Restored to' : 'Restore to'}</th></tr></thead>
                  <tbody>{r.items.map((i) => (
                    <tr key={i.field}><th scope="row">{i.field}</th>{r.mode !== 'recreate' && <td data-label={r.status === 'SUCCEEDED' ? 'Was' : 'Expected now'}><Value {...i.current} /></td>}{r.conflict && <td data-label="Found">{live[i.field] ? <Value {...live[i.field]} /> : <span className="text-muted">Not reported</span>}</td>}<td data-label={r.status === 'SUCCEEDED' ? 'Restored to' : 'Restore to'}><Value past {...i.target} /></td></tr>
                  ))}</tbody>
                </table></div></div>
              </Panel>
              <div className="sections">
                <Panel title="Progress"><div className="panel-body"><ol className="track-list">{r.timeline.map((t, i) => (
                  <li key={i} className={{ SUCCEEDED: 'good', FAILED: 'bad', CONFLICT: 'bad' }[t.status] || ''}><strong style={{ fontWeight: 600 }}>{t.note === 'Requested' ? 'Requested' : recoveryStatusLabel(t.status)}</strong>{t.note && t.note !== 'Requested' && <div>{t.note}</div>}<span className="when">{formatDate(t.at)}{t.by ? `, ${t.by}` : ''}</span></li>
                ))}</ol></div></Panel>
                <Panel title="Details"><div className="panel-body"><dl className="facts">
                  <dt>Project</dt><dd><Link to={`/app/projects/${r.projectId}`}>{r.projectName}</Link></dd>
                  <dt>Original change</dt><dd><Link to={`/app/events/${r.eventId}`}>Open</Link></dd>
                  {r.incidentId && <><dt>Incident</dt><dd><Link to={`/app/incidents/${r.incidentId}`}>Open</Link></dd></>}
                  {r.reason && <><dt>Reason</dt><dd>{r.reason}</dd></>}
                  <dt>Requested by</dt><dd>{r.requestedBy}</dd>
                  {r.approvedBy && <><dt>Approved by</dt><dd>{r.approvedBy}</dd></>}
                  {waiting && <><dt>Expires</dt><dd>{formatDate(r.expiresAt)}</dd></>}
                  <dt>Restore ID</dt><dd className="mono">{r.id}</dd>
                </dl></div></Panel>
              </div>
            </div>
          </div>
          <ConfirmDialog show={dialog === 'approve' && !stepUp.asking} title="Approve this restore" confirmLabel="Approve and restore" tone="restore" busy={approve.isPending} onClose={() => setDialog(null)} onConfirm={() => approve.mutate(r.stepUp)}>Your application will write {r.mode === 'recreate' ? 'the deleted record' : r.fields.join(', ')} to <strong>{name}</strong>. If the live record has changed, nothing is written.</ConfirmDialog>
          <ConfirmDialog show={dialog === 'cancel'} title="Cancel this restore" confirmLabel="Cancel restore" tone="danger" busy={cancel.isPending} onClose={() => setDialog(null)} onConfirm={() => cancel.mutate()}>Nothing will be written. You can request it again later.</ConfirmDialog>
          {stepUp.dialog}
        </>
      );
    }}</QueryView>
  );
}
