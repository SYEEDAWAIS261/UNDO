import { useState } from 'react';
import { Button, Modal } from 'react-bootstrap';
import Add from '@mui/icons-material/Add';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { useToast } from '../../contexts/ToastContext.jsx';
import { Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Empty, QueryView } from '../../components/Feedback.jsx';
import { Check, Field, FormError, useZodForm } from '../../components/Forms.jsx';
import { DataTable } from '../../components/Lists.jsx';
import { Status } from '../../components/Status.jsx';
import { describeWindow, formatNumber } from '../../utils/format.js';
import { useProject } from './ProjectLayout.jsx';

const VERB = { CREATE: 'created', UPDATE: 'updated', DELETE: 'deleted', ANY: 'changed in any way' };
export const describeRule = (r) => `More than ${formatNumber(r.threshold)}${r.metric === 'percentage' ? '% of' : ''} ${r.resource ? `${r.resource} records` : 'records'} ${r.field ? `with a changed "${r.field}"` : VERB[r.operation]} within ${describeWindow(r.windowSeconds)}${r.perActor ? ' by one person' : ''}`;

const whole = (max) => z.number('Enter a number').int('Enter a whole number').min(1, 'Must be at least 1').max(max, `Must be at most ${formatNumber(max)}`);
const schema = z.object({ name: z.string().trim().min(1, 'Enter a name').max(120), operation: z.string(), resource: z.string().trim().max(100), field: z.string().trim().max(512), metric: z.string(), threshold: whole(1_000_000), amount: whole(86400), unit: z.string(), severity: z.string(), perActor: z.boolean(), enabled: z.boolean() })
  .refine((v) => v.metric !== 'percentage' || v.threshold < 100, { path: ['threshold'], message: 'Must be below 100%' })
  .refine((v) => v.amount * Number(v.unit) >= 10 && v.amount * Number(v.unit) <= 86400, { path: ['amount'], message: 'Between 10 seconds and 24 hours' });
const EMPTY = { name: '', operation: 'DELETE', resource: '', field: '', metric: 'count', threshold: 100, amount: 1, unit: '60', severity: 'high', perActor: false, enabled: true };
const toForm = (r) => { const unit = r.windowSeconds % 3600 === 0 ? 3600 : r.windowSeconds % 60 === 0 ? 60 : 1; return { ...r, resource: r.resource || '', field: r.field || '', amount: r.windowSeconds / unit, unit: String(unit) }; };

export default function Rules() {
  const { project, isOwner } = useProject();
  const path = `/projects/${project.id}/rules`;
  const query = useGet(path);
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const remove = useAct(() => api.delete(`${path}/${removing.id}`), { success: 'The rule was deleted', onSuccess: () => setRemoving(null) });
  const toggle = useAct(({ id, ...r }) => api.put(`${path}/${id}`, { ...r, enabled: !r.enabled }), { success: (r) => `"${r.name}" is ${r.enabled ? 'on' : 'off'}`, keepPending: true });
  const isOn = (r) => (toggle.isPending && toggle.variables.id === r.id ? !toggle.variables.enabled : r.enabled);
  return (
    <>
      <Panel title="Detection rules" text="Fixed thresholds that you control. When one is passed, UNDO opens an incident and notifies the owners. It never changes your data." actions={isOwner && <Button onClick={() => setEditing({})}><Add />New rule</Button>}>
        <QueryView query={query} empty={<Empty title="No rules">Without rules, UNDO records changes but does not point out unusual activity.</Empty>}>{(rows) => (
          <DataTable caption="Detection rules" rows={rows} columns={[
            { label: 'Rule', render: (r) => <><strong style={{ fontWeight: 600 }}>{r.name}</strong><span className="sub">{describeRule(r)}</span></> },
            { label: 'Severity', render: (r) => <Status type="severity" value={r.severity} /> },
            { label: 'Active', render: (r) => (isOwner ? <div className="form-check form-switch"><input type="checkbox" role="switch" className="form-check-input" aria-label={`Rule ${r.name}`} checked={isOn(r)} disabled={toggle.isPending} onChange={() => toggle.mutate(r)} /></div> : r.enabled ? 'On' : 'Off') },
            { label: 'Actions', hideLabel: true, right: true, render: (r) => isOwner && <span className="row-flex justify-content-end flex-nowrap"><Button size="sm" variant="outline" onClick={() => setEditing(r)}>Edit</Button><Button size="sm" variant="outline" onClick={() => setRemoving(r)}>Delete</Button></span> },
          ]} />
        )}</QueryView>
      </Panel>
      {editing && <RuleForm path={path} rule={editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog show={Boolean(removing)} title={`Delete "${removing?.name}"`} confirmLabel="Delete rule" tone="danger" busy={remove.isPending} onClose={() => setRemoving(null)} onConfirm={() => remove.mutate()}>Existing incidents stay.</ConfirmDialog>
    </>
  );
}

function RuleForm({ path, rule, onClose }) {
  const client = useQueryClient();
  const toast = useToast();
  const form = useZodForm(schema, rule.id ? toForm(rule) : EMPTY);
  const percentage = form.watch('metric') === 'percentage';
  const save = form.submit(async ({ amount, unit, resource, field, ...v }) => {
    const body = { name: v.name, operation: v.operation, metric: v.metric, threshold: v.threshold, severity: v.severity, perActor: v.perActor, enabled: v.enabled, resource: resource || null, field: field || null, windowSeconds: amount * Number(unit) };
    await (rule.id ? api.put(`${path}/${rule.id}`, body) : api.post(path, body));
    client.invalidateQueries();
    toast.success('The rule was saved');
    onClose();
  });
  return (
    <Modal show onHide={onClose} centered size="lg" aria-labelledby="rule-title"><form noValidate onSubmit={save}>
      <Modal.Header closeButton><Modal.Title id="rule-title" as="h2">{rule.id ? 'Edit rule' : 'New rule'}</Modal.Title></Modal.Header>
      <Modal.Body className="form-stack">
        <FormError form={form} />
        <Field form={form} name="name" label="Name" placeholder="Mass deletion" />
        <div className="form-grid"><Field form={form} name="operation" label="Change" as="select"><option value="DELETE">Deleted</option><option value="UPDATE">Updated</option><option value="CREATE">Created</option><option value="ANY">Any change</option></Field><Field form={form} name="resource" label="Resource (optional)" placeholder="product" hint="Empty means every resource." /><Field form={form} name="field" label="Changed field (optional)" placeholder="price" hint="Counts updates of this field only." /></div>
        <div className="form-grid"><Field form={form} name="metric" label="Measure" as="select"><option value="count">Number of records</option><option value="percentage">Percent of known records</option></Field><Field form={form} name="threshold" label={percentage ? 'More than (%)' : 'More than'} type="number" min={1} numeric /></div>
        <div className="form-grid"><Field form={form} name="amount" label="Within" type="number" min={1} numeric /><Field form={form} name="unit" label="Unit" as="select"><option value="1">Seconds</option><option value="60">Minutes</option><option value="3600">Hours</option></Field><Field form={form} name="severity" label="Severity" as="select"><option value="critical">Critical</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></Field></div>
        <Check form={form} name="perActor" label="Count each person separately" hint="Triggers only when one person or system passes the threshold alone." />
        {percentage && <p className="text-muted">Percentage rules start working when UNDO knows at least 10 records.</p>}
      </Modal.Body>
      <Modal.Footer><Button variant="outline" onClick={onClose}>Cancel</Button><Button type="submit" disabled={form.busy}>{form.busy ? 'Saving…' : 'Save rule'}</Button></Modal.Footer>
    </form></Modal>
  );
}
