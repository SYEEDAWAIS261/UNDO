import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Modal } from 'react-bootstrap';
import Restore from '@mui/icons-material/RestoreOutlined';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { useQueryClient } from '@tanstack/react-query';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { Empty, Note, QueryView } from '../../components/Feedback.jsx';
import { recordPath } from '../../components/Lists.jsx';
import { Value } from '../../components/Values.jsx';
import { approvalLabel, formatDate, plural } from '../../utils/format.js';
import { useToast } from '../../contexts/ToastContext.jsx';
import { isFresh, useStepUp } from '../../components/TwoFactor.jsx';

/** Step 1 and 2 of a restore: choose the values, then confirm. Nothing is written here. */
export default function RestorePreview() {
  const [params] = useSearchParams();
  const body = { eventId: params.get('eventId'), mode: params.get('mode') || 'fields', target: params.get('target') || 'before' };
  const query = useGet('/recovery/preview', body, { queryFn: () => api.post('/recovery/preview', body), staleTime: 0, gcTime: 0 });
  return <QueryView query={query} rows={8}>{(plan) => <Preview key={plan.currentVersion} plan={plan} body={body} />}</QueryView>;
}

function Preview({ plan, body }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const usable = plan.items.filter((i) => !i.unchanged && !i.blocked);
  const recreate = plan.mode === 'recreate';
  // A field with a newer change starts unselected: overwriting it has to be a decision.
  const [selected, setSelected] = useState(() => new Set(usable.filter((i) => !i.newerChange).map((i) => i.field)));
  const [confirming, setConfirming] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [reason, setReason] = useState('');
  const chosen = recreate ? plan.items : usable.filter((i) => selected.has(i.field));
  const overwrites = chosen.filter((i) => plan.newerChanges.includes(i.field));
  const allowedToApprove = plan.approval === 'member' ? plan.role !== 'viewer' : plan.approval === 'owner' && plan.role === 'owner';
  // The project asks approvers for an authenticator code, and this person has no authenticator app.
  const needsTwoFactor = allowedToApprove && plan.stepUp?.required && !plan.stepUp.twoFactorEnabled;
  const canApprove = allowedToApprove && !needsTwoFactor;
  const name = plan.resourceLabel || plan.resourceId;
  const stepUp = useStepUp();
  const toast = useToast();

  const request = useAct(async (approve) => {
    // Asked before anything is created: closing the code dialog leaves no request behind.
    if (approve && plan.stepUp?.required && !isFresh(plan.stepUp)) await stepUp.ask();
    const { data } = await api.post('/recovery/requests', {
      ...body, ...(recreate ? {} : { fields: chosen.map((i) => i.field) }), expectedVersion: plan.currentVersion, acknowledgeNewerChanges: overwrites.length > 0, reason: reason.trim() || undefined,
    });
    if (approve) {
      try {
        await stepUp.run(() => api.post(`/recovery/requests/${data.id}/approve`));
      } catch (error) {
        // The request exists: open it either way, where it can still be approved.
        toast.error(error.cancelled ? 'The request was saved but not approved: no code was entered' : `The request was saved but not approved: ${error.message}`);
      }
    }
    return { data };
  }, { quiet: true, onSuccess: (r) => navigate(`/app/recovery/${r.id}`) });

  const toggle = (field) => setSelected((prev) => { const next = new Set(prev); if (!next.delete(field)) next.add(field); return next; });
  const allSelected = usable.length > 0 && usable.every((i) => selected.has(i.field));
  const title = recreate ? `Restore deleted record: ${name}` : `Restore ${name}`;

  if (!plan.canRestore && !plan.items.some((i) => i.blocked)) {
    return <><PageHead title={title} crumbs={[['Activity', '/app/activity'], [name, recordPath(plan.event)]]} /><div className="panel"><Empty title="There is nothing to restore" actions={<Link className="btn btn-primary" to={recordPath(plan.event)}>Open the history</Link>}>The record already has these values.</Empty></div></>;
  }
  return (
    <>
      <PageHead title={title} crumbs={[['Activity', '/app/activity'], [name, recordPath(plan.event)]]}>
        {recreate ? 'The record will be created again with its original ID.' : body.mode === 'record' ? `Returns the record to version ${plan.event.version}, saved ${formatDate(plan.event.occurredAt)}.` : `Brings back the values from before the change on ${formatDate(plan.event.occurredAt)}. Fields you do not select stay as they are.`}
      </PageHead>
      <div className="sections">
        {!plan.destination.ready && <Note tone="bad">This restore cannot be delivered yet. {plan.destination.reason}. <Link to={`/app/projects/${plan.event.projectId}/integrations`}>Open integrations</Link></Note>}
        {plan.destination.ready && plan.destination.reason && <Note tone="warn">{plan.destination.reason}.</Note>}
        {plan.newerChanges.length > 0 && <Note tone="warn">{body.mode === 'record' ? 'The record changed after this version. ' : 'Some of these fields changed again later. '}Restoring replaces the newer {plan.newerChanges.length === 1 ? 'value' : 'values'} of {plan.newerChanges.join(', ')}.</Note>}
        {recreate && plan.missingFields.length > 0 && <Note tone="warn">These fields were excluded from history and cannot be brought back: {plan.missingFields.join(', ')}.</Note>}
        <Panel title={recreate ? 'Values to restore' : 'Choose what to restore'}>
          <div className="panel-body"><div className="table-wrap"><table className="changes">
            <thead><tr>
              {!recreate && <th scope="col"><input type="checkbox" className="form-check-input" aria-label="Select all fields" checked={allSelected} ref={(el) => { if (el) el.indeterminate = !allSelected && selected.size > 0; }} onChange={() => setSelected(new Set(allSelected ? [] : usable.map((i) => i.field)))} /></th>}
              <th scope="col">Field</th>{!recreate && <th scope="col">Now</th>}<th scope="col">{recreate ? 'Value' : 'Will become'}</th>
            </tr></thead>
            <tbody>{plan.items.map((i) => {
              const off = i.unchanged || Boolean(i.blocked);
              const id = `field-${i.field}`;
              return (
                <tr key={i.field} className={off || (!recreate && !selected.has(i.field)) ? 'off' : ''}>
                  {!recreate && <td className="check"><input id={id} type="checkbox" className="form-check-input" checked={selected.has(i.field)} disabled={off} onChange={() => toggle(i.field)} /></td>}
                  <th scope="row"><label htmlFor={id}>{i.field}</label>{i.unchanged && <span className="note" style={{ color: 'var(--muted)' }}>Already has this value</span>}{i.newerChange && <span className="note">Changed again later</span>}{i.blocked && <span className="note">{i.blocked}</span>}</th>
                  {!recreate && <td data-label="Now"><Value {...i.current} /></td>}
                  <td data-label={recreate ? 'Value' : 'Will become'}><Value past {...i.target} /></td>
                </tr>
              );
            })}</tbody>
          </table></div></div>
        </Panel>
        <div className="form-actions">
          <Button variant="restore" disabled={!chosen.length || !plan.destination.ready} onClick={() => setConfirming(true)}><Restore />{recreate ? 'Continue' : chosen.length ? `Continue with ${plural(chosen.length, 'field')}` : 'Select a field'}</Button>
          <Link className="btn btn-outline" to={`/app/events/${plan.event.id}`}>Back to the change</Link>
        </div>
      </div>

      <Modal show={confirming && !stepUp.asking} onHide={() => setConfirming(false)} centered size="lg" aria-labelledby="restore-title">
        <Modal.Header closeButton><Modal.Title id="restore-title" as="h2">{canApprove ? 'Confirm this restore' : 'Request this restore'}</Modal.Title></Modal.Header>
        <Modal.Body><div className="form-stack">
          {request.error && !request.error.cancelled && <Note tone="bad">{request.error.message}{request.error.code === 'VERSION_CONFLICT' && <> <button type="button" className="btn btn-link p-0 align-baseline" style={{ color: 'inherit' }} onClick={() => client.invalidateQueries()}>Load the new preview</button></>}{request.error.details?.recoveryId && <> <Link to={`/app/recovery/${request.error.details.recoveryId}`}>Open it</Link></>}</Note>}
          <p>{recreate ? <>Your application will create <strong>{name}</strong> again with {plural(chosen.length, 'field')}.</> : <>Your application will write {chosen.length === 1 ? 'this value' : 'these values'} to <strong>{name}</strong>. Nothing else in the record changes.</>}</p>
          {!recreate && <div className="table-wrap" style={{ maxHeight: 260 }}><table className="changes keep"><tbody>{chosen.map((i) => <tr key={i.field}><th scope="row">{i.field}</th><td><Value {...i.current} /></td><td><Value past {...i.target} /></td></tr>)}</tbody></table></div>}
          <div><label className="form-label" htmlFor="reason">Reason (optional)</label><input id="reason" className="form-control" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Saved with the restore in history" /></div>
          {overwrites.length > 0 && <div className="form-check"><input id="understood" type="checkbox" className="form-check-input" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} /><label className="form-check-label" htmlFor="understood">Replace the newer {overwrites.length === 1 ? 'value' : 'values'} of {overwrites.map((i) => i.field).join(', ')}</label></div>}
          {needsTwoFactor && <Note tone="warn">This project asks approvers for a code from their authenticator app. <Link to="/app/security">Turn on two-factor authentication</Link> to approve, or send the request for another approver.</Note>}
          {!canApprove && !needsTwoFactor && <Note>After you send the request, it waits for approval. Who can approve: {approvalLabel(plan.approval).toLowerCase()}.</Note>}
        </div></Modal.Body>
        <Modal.Footer>
          <Button variant="outline" onClick={() => setConfirming(false)}>Go back</Button>
          {canApprove && <Button variant="outline" disabled={request.isPending || (overwrites.length > 0 && !understood)} onClick={() => request.mutate(false)}>Request only</Button>}
          <Button variant="restore" disabled={request.isPending || (overwrites.length > 0 && !understood)} onClick={() => request.mutate(canApprove)}>{request.isPending ? 'Working…' : canApprove ? 'Approve and restore' : 'Request restore'}</Button>
        </Modal.Footer>
      </Modal>
      {stepUp.dialog}
    </>
  );
}
