import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import Restore from '@mui/icons-material/RestoreOutlined';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Note, QueryView } from '../../components/Feedback.jsx';
import { recordPath } from '../../components/Lists.jsx';
import { ChangeTable } from '../../components/Values.jsx';
import { Status } from '../../components/Status.jsx';
import { formatBytes, formatDate, OPERATION_LABEL } from '../../utils/format.js';

const SETTLE = {
  commit: ['Mark as committed', 'Confirm that your database contains this change. It then counts as the latest version of the record.'],
  cancel: ['Mark as cancelled', 'Confirm that this change never reached your database.'],
};

export default function EventDetail() {
  const { id } = useParams();
  const query = useGet(`/events/${id}/compare`);
  const access = useGet(`/events/${id}`);
  const [dialog, setDialog] = useState(null);
  const settle = useAct((action) => api.post(`/events/${id}/${action}`, { reason: 'Settled in the dashboard' }), { success: 'The event status was updated', onSuccess: () => setDialog(null) });
  const canRequest = ['owner', 'member'].includes(access.data?.role);

  return (
    <QueryView query={query} rows={10}>{({ event: e, fields, currentVersion, currentlyDeleted }) => {
      const isDelete = e.operation.endsWith('DELETE');
      const committed = e.status === 'COMMITTED';
      const name = e.resourceLabel || e.resourceId;
      const undo = isDelete ? (currentlyDeleted ? 'Restore this record' : 'Compare and restore') : 'Restore previous values';
      return (
        <>
          <PageHead title={`${OPERATION_LABEL[e.operation]}: ${name}`} crumbs={[['Activity', `/app/activity?projectId=${e.projectId}`], [name, recordPath(e)]]}
            actions={committed && canRequest && <>
              {e.operation !== 'CREATE' && <Link className="btn btn-restore" to={`/app/recovery/new?eventId=${e.id}`}><Restore />{undo}</Link>}
              {!isDelete && e.version < currentVersion && <Link className="btn btn-outline" to={`/app/recovery/new?eventId=${e.id}&mode=record&target=after`}>Return record to this version</Link>}
            </>}>
            {e.actor ? `By ${e.actor.name || e.actor.id}, ` : ''}{formatDate(e.occurredAt)}
          </PageHead>
          <div className="sections">
            {e.status === 'PENDING' && <Note tone="warn">Your application has not confirmed that this change was written, so it cannot be restored yet. {canRequest && <span className="d-block mt-2"><Button size="sm" variant="outline" onClick={() => setDialog('commit')}>Mark as committed</Button>{' '}<Button size="sm" variant="outline" onClick={() => setDialog('cancel')}>Mark as cancelled</Button></span>}</Note>}
            {['FAILED', 'CANCELLED'].includes(e.status) && <Note>This change never took effect{e.statusReason ? `: ${e.statusReason}` : '.'}</Note>}
            {e.source === 'observed' && <Note tone="warn">UNDO found this change while preparing a restore. Your application did not report it.</Note>}
            {e.confirmedLate && <Note>A change that happened after this one was confirmed first. The record therefore kept its newer values.</Note>}
            {e.drift.length > 0 && <Note tone="warn">Before this change, {e.drift.map((d) => `"${d.field}"`).join(', ')} had already been changed without UNDO being told.</Note>}
            {currentlyDeleted && !isDelete && <Note>This record is deleted now.</Note>}
            <div className="split">
              <Panel title={isDelete ? 'Record before deletion' : e.operation === 'CREATE' ? 'Record as created' : 'Version comparison'} text={committed && !currentlyDeleted ? 'Blue values are history. "Now" is the last state UNDO knows.' : undefined}>
                <div className="panel-body"><ChangeTable changes={fields} showCurrent={committed && !currentlyDeleted} /></div>
              </Panel>
              <Panel title="Details"><div className="panel-body"><dl className="facts">
                <dt>Status</dt><dd><Status type="event" value={e.status} /></dd>
                <dt>Version</dt><dd>{e.version ? `${e.version} of ${currentVersion}` : 'None until confirmed'}</dd>
                <dt>Project</dt><dd><Link to={`/app/projects/${e.projectId}`}>{e.projectName}</Link></dd>
                <dt>Resource</dt><dd>{e.resource}</dd>
                <dt>Record ID</dt><dd className="mono">{e.resourceId}</dd>
                <dt>Event ID</dt><dd className="mono">{e.id}</dd>
                {e.requestId && <><dt>Request ID</dt><dd className="mono">{e.requestId}</dd></>}
                {e.bulkId && <><dt>Bulk change</dt><dd><span className="mono">{e.bulkId}</span></dd></>}
                {e.recoveryId && <><dt>Restore</dt><dd><Link to={`/app/recovery/${e.recoveryId}`}>Open the restore</Link></dd></>}
                {e.redactedFields.length > 0 && <><dt>Excluded</dt><dd>{e.redactedFields.join(', ')}</dd></>}
                <dt>Stored size</dt><dd>{formatBytes(e.sizeBytes)}</dd>
                {e.metadata && Object.entries(e.metadata).map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd></div>)}
              </dl></div></Panel>
            </div>
          </div>
          <ConfirmDialog show={Boolean(dialog)} title={dialog && SETTLE[dialog][0]} confirmLabel={dialog && SETTLE[dialog][0]} busy={settle.isPending} onClose={() => setDialog(null)} onConfirm={() => settle.mutate(dialog)}>{dialog && SETTLE[dialog][1]}</ConfirmDialog>
        </>
      );
    }}</QueryView>
  );
}
