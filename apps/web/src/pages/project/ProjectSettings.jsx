import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { useToast } from '../../contexts/ToastContext.jsx';
import { Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Note, QueryView } from '../../components/Feedback.jsx';
import { Check, Field, FormError, useZodForm } from '../../components/Forms.jsx';
import { Pager, Time } from '../../components/Lists.jsx';
import { sentence } from '../../utils/format.js';
import { useProject } from './ProjectLayout.jsx';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useStepUp } from '../../components/TwoFactor.jsx';

const general = z.object({ name: z.string().trim().min(1, 'Enter a project name').max(80), description: z.string().max(500), environment: z.string(), integrationType: z.string() });
const history = z.object({ retentionDays: z.number('Enter a number').int().min(1, 'At least 1 day').max(3650, 'At most 3,650 days'), excludedFields: z.string() });
const recovery = z.object({ approval: z.string(), allowApiApproval: z.boolean(), requireStepUpForApproval: z.boolean() });
const splitLines = (s) => [...new Set(s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean))];

export default function ProjectSettings() {
  const { project } = useProject();
  const { user } = useAuth();
  const s = project.settings;
  return (
    <div className="sections" style={{ maxWidth: 760 }}>
      <SettingsForm title="General" schema={general} values={{ name: project.name, description: project.description, environment: project.environment, integrationType: project.integrationType }}>{(form) => (
        <>
          <Field form={form} name="name" label="Project name" />
          <Field form={form} name="description" label="Description" as="textarea" rows={2} />
          <div className="form-grid"><Field form={form} name="environment" label="Environment" as="select"><option value="development">Development</option><option value="staging">Staging</option><option value="production">Production</option></Field><Field form={form} name="integrationType" label="Restore delivery" as="select"><option value="sdk">SDK worker</option><option value="webhook">Webhook</option></Field></div>
        </>
      )}</SettingsForm>
      <SettingsForm title="History and privacy" schema={history} values={{ retentionDays: s.retentionDays, excludedFields: s.excludedFields.join('\n') }} toBody={(v) => ({ retentionDays: v.retentionDays, excludedFields: splitLines(v.excludedFields) })}>{(form) => (
        <>
          <Field form={form} name="retentionDays" label="Keep history for (days)" type="number" min={1} numeric hint="Older changes are deleted permanently. Your plan sets the maximum." />
          <Field form={form} name="excludedFields" label="Never record these fields" as="textarea" rows={4} placeholder={'costPrice\ncustomer.phone'} hint="One per line. A plain name matches at any depth. A path with dots matches that field only. Passwords, tokens, API keys and card data are always removed. New changes are recorded without these fields. History views and restores also hide them in older changes, and keep hiding them if you remove them here later. Stored history, archives and backups still contain earlier values: this is not deletion." />
        </>
      )}</SettingsForm>
      <SettingsForm title="Recovery" schema={recovery} values={{ approval: s.approval, allowApiApproval: s.allowApiApproval, requireStepUpForApproval: s.requireStepUpForApproval }}>{(form) => (
        <>
          <Field form={form} name="approval" label="Who can approve restores" as="select"><option value="owner">Project owners</option><option value="member">Project owners and members</option><option value="two_person">An owner other than the person who asked (Business plan)</option></Field>
          <Check form={form} name="allowApiApproval" label="Let API keys approve their own restores" hint="Off by default. Turn it on only for an automation you control: code with your secret key can then restore data without a person looking at it. The key also needs the Approve restores permission, which no key has unless you choose it." />
          {form.watch('allowApiApproval') && <Note tone="warn">Restores requested by your own code will be written without human approval. Conflict checks still apply.</Note>}
          {user.twoFactorEnabled
            ? <Check form={form} name="requireStepUpForApproval" label="Ask for a new authenticator code before a person approves a restore" hint="A code counts for a few minutes in the browser where it was entered. Recovery codes are not accepted. People without two-factor authentication can then request restores but not approve them. Turning this on or off, and letting API keys approve while it is on, also asks for a code." />
            : <Note>New authenticator code before approving: <strong>{s.requireStepUpForApproval ? 'on' : 'off'}</strong>. To change this, <Link to="/app/security">turn on two-factor authentication</Link> for your own account first.</Note>}
          {form.watch('requireStepUpForApproval') && form.watch('allowApiApproval') && <Note tone="warn">API keys cannot enter codes: their approvals of their own restores do not ask for one.</Note>}
        </>
      )}</SettingsForm>
      <AuditTrail project={project} />
      <DeleteProject project={project} />
    </div>
  );
}

function SettingsForm({ title, schema, values, toBody = (v) => v, children }) {
  const { project } = useProject();
  const client = useQueryClient();
  const toast = useToast();
  const form = useZodForm(schema, values);
  const stepUp = useStepUp();
  const save = async (v) => {
    try {
      // Some recovery changes ask for a fresh code; the server says so and the dialog opens.
      await stepUp.run(() => api.patch(`/projects/${project.id}`, toBody(v)));
    } catch (error) {
      if (error.cancelled) return;
      throw error;
    }
    form.reset(v); client.invalidateQueries(); toast.success(`${title} settings were saved`);
  };
  return (
    <Panel title={title}><form className="panel-body form-stack" noValidate onSubmit={form.submit(save)}>
      <FormError form={form} />{children(form)}
      <div><Button type="submit" disabled={form.busy || !form.formState.isDirty}>{form.busy ? 'Saving…' : 'Save changes'}</Button></div>
    </form>{stepUp.dialog}</Panel>
  );
}

function AuditTrail({ project }) {
  const [page, setPage] = useState(1);
  const query = useGet(`/projects/${project.id}/audit`, { page, limit: 10 }, { keep: true });
  return <Panel title="Project log" text="Changes to settings, keys, people and restores."><QueryView query={query} empty={<div className="panel-body text-muted">Nothing yet.</div>}>{(rows, meta) => <><ul className="list">{rows.map((r, i) => <li key={i} className="list-row"><div>{sentence(r.action.replace('.', ' '))}<span className="sub">{r.actor || 'System'}{r.target ? `, ${r.target}` : ''}</span></div><span className="text-muted"><Time value={r.createdAt} /></span></li>)}</ul><Pager meta={meta} onPage={setPage} /></>}</QueryView></Panel>;
}

function DeleteProject({ project }) {
  const navigate = useNavigate();
  const [show, setShow] = useState(false);
  const remove = useAct((confirmName) => api.delete(`/projects/${project.id}`, { confirmName }), { success: 'The project was deleted', leaves: true, onSuccess: () => navigate('/app/projects') });
  return (
    <Panel title="Delete project" className="panel-danger"><div className="panel-body"><p>Its keys stop working immediately. The stored history is removed permanently after 30 days. Your application's own data is not touched.</p><Button className="mt-3" variant="outline-danger" onClick={() => setShow(true)}>Delete project</Button></div>
      <ConfirmDialog show={show} title={`Delete ${project.name}`} confirmLabel="Delete project" tone="danger" confirmText={project.name} busy={remove.isPending} onClose={() => setShow(false)} onConfirm={(typed) => remove.mutate(typed)}>Your application can no longer record changes or receive restores.</ConfirmDialog>
    </Panel>
  );
}
