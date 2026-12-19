import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast } from '../../contexts/ToastContext.jsx';
import { Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, QueryView } from '../../components/Feedback.jsx';
import { Field, FormError, rules, useZodForm } from '../../components/Forms.jsx';
import { DataTable } from '../../components/Lists.jsx';
import { formatDate, sentence } from '../../utils/format.js';
import { useProject } from './ProjectLayout.jsx';

const VIA = { organization_owner: 'Organization owner', organization_admin: 'Organization administrator' };
const ROLES = ['owner', 'member', 'viewer'].map((r) => <option key={r} value={r}>{sentence(r)}</option>);

export default function Members() {
  const { project, isOwner } = useProject();
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const path = `/projects/${project.id}`;
  const query = useGet(`${path}/members`);
  const [removing, setRemoving] = useState(null);
  const form = useZodForm(z.object({ email: rules.email, role: z.string() }), { email: '', role: 'member' });
  const setRole = useAct(({ id, role }) => api.patch(`${path}/members/${id}`, { role }), { success: 'The role was changed', keepPending: true });
  const remove = useAct((m) => api.delete(m.invitation ? `${path}/invitations/${m.id}` : `${path}/members/${m.id}`), {
    leaves: removing?.id === user.id,
    success: 'Access was removed', onSuccess: (_d, m) => { setRemoving(null); if (m.id === user.id) navigate('/app/projects'); },
  });
  return (
    <div className="sections">
      <Panel title="People with access">
        <QueryView query={query}>{({ members, invitations }) => (
          <DataTable caption="Project team" rows={[...members, ...invitations.map((i) => ({ ...i, invitation: true, name: i.email }))]} columns={[
            { label: 'Person', render: (m) => <><strong style={{ fontWeight: 600 }}>{m.name}</strong><span className="sub">{m.invitation ? `Invited, expires ${formatDate(m.expiresAt)}` : m.email}</span></> },
            { label: 'Role', render: (m) => (VIA[m.via] ? VIA[m.via] : isOwner && !m.invitation ? <select className="form-select" style={{ width: 130 }} aria-label={`Role of ${m.name}`} value={setRole.isPending && setRole.variables.id === m.id ? setRole.variables.role : m.role} disabled={setRole.isPending} onChange={(e) => setRole.mutate({ id: m.id, role: e.target.value })}>{ROLES}</select> : sentence(m.role)) },
            { label: 'Remove', hideLabel: true, right: true, render: (m) => !VIA[m.via] && (isOwner || m.id === user.id) && <Button size="sm" variant="outline" onClick={() => setRemoving(m)}>{m.id === user.id ? 'Leave project' : 'Remove'}</Button> },
          ]} />
        )}</QueryView>
      </Panel>
      {isOwner && (
        <Panel title="Invite someone">
          <form className="panel-body" noValidate onSubmit={form.submit(async (v) => {
            const { data } = await api.post(`${path}/members`, v);
            toast.success(data.emailStatus === 'queued' ? `Invitation sent to ${v.email}` : 'Invitation created. No email was sent, because SMTP is not configured'); form.reset(); query.refetch();
          })}><FormError form={form} /><div className="row-flex" style={{ alignItems: 'flex-end' }}><div style={{ flex: '1 1 260px', maxWidth: 380 }}><Field form={form} name="email" type="email" label="Email address" placeholder="name@company.com" /></div><div style={{ width: 140 }}><Field form={form} name="role" label="Role" as="select">{ROLES}</Field></div><Button type="submit" disabled={form.busy}>Send invitation</Button></div></form>
        </Panel>
      )}
      <Panel title="What each role can do"><div className="panel-body"><dl className="facts"><dt>Viewer</dt><dd>See activity, history and incidents.</dd><dt>Member</dt><dd>Also request restores and handle incidents.</dd><dt>Owner</dt><dd>Also approve restores and manage keys, integrations, rules, people and settings.</dd></dl></div></Panel>
      <ConfirmDialog show={Boolean(removing)} title={removing?.id === user.id ? 'Leave this project' : 'Remove access'} confirmLabel={removing?.id === user.id ? 'Leave project' : 'Remove'} tone="danger" busy={remove.isPending} onClose={() => setRemoving(null)} onConfirm={() => remove.mutate(removing)}>{removing?.name} will no longer see {project.name}.</ConfirmDialog>
    </div>
  );
}
