import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { PageHead } from '../../components/Layout.jsx';
import { ConfirmDialog, Empty, Note, QueryView } from '../../components/Feedback.jsx';
import { DataTable, FilterSelect, Pager, ProjectFilter, RecordName, Time, useFilters } from '../../components/Lists.jsx';
import { DemoChip, Status } from '../../components/Status.jsx';
import { plural } from '../../utils/format.js';
import { useStepUp } from '../../components/TwoFactor.jsx';

const STATUSES = [['', 'All restores'], ['PENDING_APPROVAL', 'Waiting for approval'], ['QUEUED,EXECUTING', 'In progress'], ['SUCCEEDED', 'Restored'], ['FAILED,CONFLICT', 'Failed or conflict'], ['CANCELLED,EXPIRED', 'Cancelled or expired']];
const MODE = { fields: 'Selected fields', record: 'Whole record', recreate: 'Deleted record' };

export default function RecoveryCenter() {
  const [f, set] = useFilters();
  const [confirming, setConfirming] = useState(false);
  const query = useGet('/recovery/requests', { projectId: f.projectId, status: f.status, batchId: f.batchId, page: f.page }, { keep: true, refetchInterval: 5000 });
  const waiting = useGet('/recovery/requests', { batchId: f.batchId, status: 'PENDING_APPROVAL', limit: 1 }, { enabled: Boolean(f.batchId), refetchInterval: 5000 });
  const stepUp = useStepUp();
  // The list does not describe the project's setting: the server's STEP_UP_REQUIRED opens the code dialog.
  const approveAll = useAct(() => stepUp.run(() => api.post(`/recovery/batches/${f.batchId}/approve`)), {
    success: (r) => `${plural(r.approved, 'restore')} approved${r.conflicts ? `, ${r.conflicts} stopped by conflicts` : ''}${r.failed.length ? `, ${r.failed.length} could not be approved` : ''}`,
    onSuccess: () => setConfirming(false),
  });
  const waitingCount = waiting.meta?.total || 0;

  return (
    <>
      <PageHead title="Recovery" actions={<Link className="btn btn-outline" to="/app/activity?status=COMMITTED">Find a change to restore</Link>}>Restores are requested from a change, approved by a person, and written by your own application.</PageHead>
      {f.batchId && (
        <Note className="mb-3">Showing one group of restores. {waitingCount > 0 && <>{plural(waitingCount, 'restore')} {waitingCount === 1 ? 'is' : 'are'} waiting. <Button size="sm" variant="restore" className="ms-1" onClick={() => setConfirming(true)}>Approve {waitingCount === 1 ? 'it' : `all ${waitingCount}`}</Button>{' '}</>}<Link to="/app/recovery">Show all restores</Link></Note>
      )}
      <div className="filters">
        <ProjectFilter value={f.projectId} onChange={(projectId) => set({ projectId })} />
        <FilterSelect label="Status" value={f.status} onChange={(status) => set({ status })} options={STATUSES} />
      </div>
      <div className="panel">
        <QueryView query={query} empty={<Empty title={f.status || f.projectId ? 'No restores match these filters' : 'Nothing has been restored yet'} actions={<Link className="btn btn-primary" to="/app/activity">Open activity</Link>}>Open a change, choose the fields you want back, and request a restore.</Empty>}>
          {(rows, meta) => (
            <>
              <DataTable caption="Restores" rows={rows} columns={[
                { label: 'Record', render: (r) => <RecordName item={r} to={`/app/recovery/${r.id}`} /> },
                { label: 'What', render: (r) => <>{MODE[r.mode]}<span className="sub">{r.mode === 'recreate' ? plural(r.fields.length, 'field') : r.fields.slice(0, 3).join(', ')}{r.mode !== 'recreate' && r.fields.length > 3 && ` and ${r.fields.length - 3} more`}</span></> },
                { label: 'Project', render: (r) => r.projectName },
                { label: 'Requested by', render: (r) => <>{r.requestedBy}{r.isDemo && <span className="sub"><DemoChip /></span>}</> },
                { label: 'When', render: (r) => <Time value={r.createdAt} /> },
                { label: 'Status', render: (r) => <><Status type="recovery" value={r.status} />{r.skippedFields?.length > 0 && <span className="sub">{r.skippedFields.length} skipped: not a complete restore</span>}</> },
              ]} />
              <Pager meta={meta} onPage={(page) => set({ page })} />
            </>
          )}
        </QueryView>
      </div>
      <ConfirmDialog show={confirming && !stepUp.asking} title={`Approve ${plural(waitingCount, 'restore')}`} confirmLabel="Approve all" tone="restore" busy={approveAll.isPending} onClose={() => setConfirming(false)} onConfirm={() => approveAll.mutate()}>
        Your application will write these values to its database. A record that changed in the meantime is skipped and reported as a conflict.
      </ConfirmDialog>
      {stepUp.dialog}
    </>
  );
}
