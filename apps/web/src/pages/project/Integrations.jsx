import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Modal } from 'react-bootstrap';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { useToast } from '../../contexts/ToastContext.jsx';
import { Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Empty, Note, QueryView, SecretsDialog } from '../../components/Feedback.jsx';
import { Check, Field, FormError, useZodForm } from '../../components/Forms.jsx';
import { DataTable, Pager, Time } from '../../components/Lists.jsx';
import { Status } from '../../components/Status.jsx';
import { useProject } from './ProjectLayout.jsx';

export default function Integrations() {
  const { project, isOwner } = useProject();
  const query = useGet(`/projects/${project.id}/integrations`, {}, { refetchInterval: 10_000 });
  return (
    <QueryView query={query} rows={8}>{(d) => (
      <div className="sections">
        {d.integrationType === 'sdk'
          ? <Panel title="Restore delivery: SDK worker" text="Your application asks UNDO for approved restores. No public URL is needed."><div className="panel-body"><dl className="facts"><dt>Last check by your app</dt><dd><Time value={d.lastRestorePollAt} /></dd></dl>{!d.lastRestorePollAt && <Note className="mt-3">Call <code>undo.startRestoreWorker()</code> when your backend starts. <Link to="/docs/restore-handlers">Guide</Link></Note>}</div></Panel>
          : <Webhook project={project} webhook={d.webhook} isOwner={isOwner} />}
        <Resources project={project} rows={d.resources} isOwner={isOwner} />
        {d.integrationType === 'webhook' && <Deliveries project={project} />}
        {isOwner && <p className="text-muted">To change how restores are delivered, open the <Link to={`/app/projects/${project.id}/settings`}>project settings</Link>.</p>}
      </div>
    )}</QueryView>
  );
}

function Resources({ project, rows, isOwner }) {
  const path = `/projects/${project.id}/integrations`;
  const client = useQueryClient();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const form = useZodForm(z.object({ resource: z.string().trim().min(1, 'Enter the resource name').max(100), label: z.string().trim().max(100), recreate: z.boolean() }), { resource: '', label: '', recreate: false });
  const toggle = useAct((r) => api.put(`${path}/${encodeURIComponent(r.resource)}`, { enabled: !r.enabled }), { success: (r) => `Restores for "${r.resource}" are ${r.enabled ? 'on' : 'off'}`, keepPending: true });
  const remove = useAct(() => api.delete(`${path}/${encodeURIComponent(removing.resource)}`), { success: 'The handler was removed', onSuccess: () => setRemoving(null) });
  return (
    <Panel title="Restore handlers" text="Resources your application can restore. The SDK registers them when your app starts." actions={isOwner && <Button variant="outline" onClick={() => setAdding(true)}>Add by hand</Button>}>
      {rows.length ? (
        <DataTable caption="Restore handlers" rows={rows} rowKey={(r) => r.resource} columns={[
          { label: 'Resource', render: (r) => <><strong style={{ fontWeight: 600 }}>{r.label}</strong><span className="sub mono">{r.resource}</span></> },
          { label: 'Can restore', render: (r) => (r.capabilities.recreate ? 'Fields and deleted records' : 'Fields only') },
          { label: 'Registered', render: (r) => (r.source === 'sdk' ? <>By the SDK<span className="sub"><Time value={r.lastSyncedAt} /></span></> : 'By hand') },
          { label: 'Restores', render: (r) => (isOwner ? <div className="form-check form-switch"><input type="checkbox" role="switch" className="form-check-input" aria-label={`Allow restores for ${r.resource}`} checked={toggle.isPending && toggle.variables.resource === r.resource ? !toggle.variables.enabled : r.enabled} disabled={toggle.isPending} onChange={() => toggle.mutate(r)} /></div> : r.enabled ? 'On' : 'Off') },
          { label: 'Remove', hideLabel: true, right: true, render: (r) => isOwner && <Button size="sm" variant="outline" onClick={() => setRemoving(r)}>Remove</Button> },
        ]} />
      ) : <Empty title="No restore handlers" actions={<Link className="btn btn-outline" to="/docs/restore-handlers">How to add one</Link>}>Changes are recorded without a handler, but they cannot be restored until your application registers one.</Empty>}
      <Modal show={adding} onHide={() => setAdding(false)} centered aria-labelledby="add-handler"><form noValidate onSubmit={form.submit(async (v) => { await api.put(`${path}/${encodeURIComponent(v.resource)}`, { label: v.label || v.resource, recreate: v.recreate }); client.invalidateQueries(); toast.success('The handler was added'); form.reset(); setAdding(false); })}>
        <Modal.Header closeButton><Modal.Title id="add-handler" as="h2">Add a restore handler</Modal.Title></Modal.Header>
        <Modal.Body className="form-stack"><Note>Only needed when your application does not use the SDK. It must answer restore requests for this resource.</Note><FormError form={form} /><Field form={form} name="resource" label="Resource name" placeholder="product" hint="Exactly as you send it with each change." /><Field form={form} name="label" label="Display name (optional)" placeholder="Products" /><Check form={form} name="recreate" label="It can recreate deleted records" /></Modal.Body>
        <Modal.Footer><Button variant="outline" onClick={() => setAdding(false)}>Cancel</Button><Button type="submit" disabled={form.busy}>Add handler</Button></Modal.Footer>
      </form></Modal>
      <ConfirmDialog show={Boolean(removing)} title={`Remove "${removing?.resource}"`} confirmLabel="Remove handler" tone="danger" busy={remove.isPending} onClose={() => setRemoving(null)} onConfirm={() => remove.mutate()}>Its history stays. Restores are not possible until the handler is registered again. The SDK does that the next time your app starts.</ConfirmDialog>
    </Panel>
  );
}

function Webhook({ project, webhook, isOwner }) {
  const path = `/projects/${project.id}/webhook`;
  const client = useQueryClient();
  const toast = useToast();
  const [secret, setSecret] = useState(null);
  const [rotating, setRotating] = useState(false);
  const [result, setResult] = useState(null);
  const form = useZodForm(z.object({ url: z.string().trim().pipe(z.url('Enter a full URL, for example https://shop.example.com/undo/webhook')) }), { url: webhook?.url || '' });
  const test = useAct(() => api.post(`${path}/test`), { onSuccess: setResult });
  const rotate = useAct(() => api.put(path, { rotateSecret: true }), { onSuccess: (d) => { setRotating(false); setSecret(d.secret); } });
  const enable = useAct(() => api.put(path, { enabled: !webhook.enabled }), { success: 'The webhook was updated' });
  return (
    <Panel title="Restore delivery: webhook" text="UNDO sends approved restores to this address, signed with the webhook secret." actions={webhook && isOwner && <><Button size="sm" variant="outline" disabled={test.isPending} onClick={() => { setResult(null); test.mutate(); }}>{test.isPending ? 'Testing…' : 'Send test'}</Button><Button size="sm" variant="outline" disabled={enable.isPending} onClick={() => enable.mutate()}>{webhook.enabled ? 'Turn off' : 'Turn on'}</Button></>}>
      <div className="panel-body form-stack">
        {result && <Note tone={result.ok ? 'good' : 'bad'}>{result.ok ? `Your endpoint answered correctly${result.resources.length ? ` and can restore: ${result.resources.map((r) => r.resource).join(', ')}` : ''}.` : `${result.error}.`}</Note>}
        {webhook && !webhook.enabled && <Note tone="warn">The webhook is off. Approved restores cannot be delivered.</Note>}
        {isOwner ? (
          <form noValidate onSubmit={form.submit(async (v) => { const { data } = await api.put(path, v); client.invalidateQueries(); form.reset(v); if (data.secret) setSecret(data.secret); else toast.success('The webhook URL was saved'); })}>
            <FormError form={form} /><div className="row-flex" style={{ alignItems: 'flex-end' }}><div style={{ flex: '1 1 320px' }}><Field form={form} name="url" label="Webhook URL" type="url" placeholder="https://shop.example.com/undo/webhook" /></div><Button type="submit" disabled={form.busy || !form.formState.isDirty}>Save URL</Button></div>
          </form>
        ) : <p>{webhook?.url || 'No webhook URL is configured.'}</p>}
        {webhook && <dl className="facts"><dt>Signing secret</dt><dd><code>undo_whsec_…{webhook.secretLast4}</code> {isOwner && <button type="button" className="btn btn-link p-0 align-baseline ms-2" onClick={() => setRotating(true)}>Replace</button>}</dd><dt>Last verified answer</dt><dd><Time value={webhook.verifiedAt} /></dd><dt>Last delivery</dt><dd><Time value={webhook.lastDeliveryAt} />{webhook.lastDeliveryOk === false && ' (failed)'}</dd></dl>}
      </div>
      <ConfirmDialog show={rotating} title="Replace the signing secret" confirmLabel="Create new secret" busy={rotate.isPending} onClose={() => setRotating(false)} onConfirm={() => rotate.mutate()}>The old secret stops working immediately. Restores fail until your application has the new one.</ConfirmDialog>
      {secret && <SecretsDialog show title="Webhook signing secret" secrets={[{ label: 'Signing secret', env: 'UNDO_WEBHOOK_SECRET', value: secret }]} onClose={() => setSecret(null)} />}
    </Panel>
  );
}

function Deliveries({ project }) {
  const [page, setPage] = useState(1);
  const query = useGet(`/projects/${project.id}/webhook/deliveries`, { page, limit: 10 }, { keep: true, refetchInterval: 10_000 });
  return (
    <Panel title="Delivery log" text="Outcomes only. The data that was sent is not stored here.">
      <QueryView query={query} empty={<div className="panel-body text-muted">Nothing has been sent yet.</div>}>{(rows, meta) => (
        <><DataTable caption="Webhook deliveries" rows={rows} columns={[
          { label: 'Type', render: (d) => <>{d.type === 'ping' ? 'Test' : d.recoveryId ? <Link to={`/app/recovery/${d.recoveryId}`}>Restore</Link> : 'Restore'}<span className="sub">Attempt {d.attempt}</span></> },
          { label: 'Result', render: (d) => <><Status type="job" value={d.ok ? 'succeeded' : 'dead'} />{d.error && <span className="sub">{d.error}</span>}</> },
          { label: 'HTTP', render: (d) => d.httpStatus || 'None' }, { label: 'Duration', right: true, render: (d) => `${d.durationMs} ms` }, { label: 'When', render: (d) => <Time value={d.createdAt} /> },
        ]} /><Pager meta={meta} onPage={setPage} /></>
      )}</QueryView>
    </Panel>
  );
}
