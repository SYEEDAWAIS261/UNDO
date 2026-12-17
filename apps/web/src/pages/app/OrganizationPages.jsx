import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast } from '../../contexts/ToastContext.jsx';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Empty, Note, QueryView } from '../../components/Feedback.jsx';
import { Field, FormError, rules, useZodForm } from '../../components/Forms.jsx';
import { Meter } from '../../components/Charts.jsx';
import { DataTable, FilterSelect, useFilters } from '../../components/Lists.jsx';
import { PlanGrid } from '../../components/Plans.jsx';
import { formatBytes, formatDate, formatNumber } from '../../utils/format.js';

/** Picks an organization. The selector appears only when there is more than one. */
function WithOrganization({ title, text, children }) {
  const query = useGet('/organizations');
  const [f, set] = useFilters();
  return (
    <>
      <PageHead title={title}>{text}</PageHead>
      <QueryView query={query} empty={<div className="panel"><Empty title="You do not administer an organization">Ask the owner of your project's organization.</Empty></div>}>{(orgs) => {
        const org = orgs.find((o) => o.id === f.org) || orgs[0];
        return <>{orgs.length > 1 && <div className="filters"><FilterSelect label="Organization" value={org.id} onChange={(v) => set({ org: v })} options={orgs.map((o) => [o.id, o.name])} /></div>}<div key={org.id}>{children(org)}</div></>;
      }}</QueryView>
    </>
  );
}

export const Usage = () => <WithOrganization title="API usage" text="What this organization used this month, compared with its plan.">{(org) => <UsageBody org={org} />}</WithOrganization>;
function UsageBody({ org }) {
  const query = useGet('/usage', { organizationId: org.id });
  return (
    <QueryView query={query}>{(u) => (
      <div className="sections">
        <Panel title={`${u.plan.name} plan`} text={`Month ${u.month}`} actions={<Link className="btn btn-outline btn-sm" to="/app/billing">See plans</Link>}>
          <div className="panel-body form-stack">
            <Meter label="Events this month" used={u.monthlyEvents} limit={u.plan.limits.monthlyEvents} />
            <Meter label="Projects" used={u.projects} limit={u.plan.limits.projects} />
            <p className="text-muted">When the event limit is reached, new changes are refused until the next month or until you change the plan. You are notified at 80% and at 100%.</p>
          </div>
        </Panel>
        <Panel title="Requests"><div className="panel-body"><dl className="facts">
          <dt>Signed API requests this month</dt><dd className="num">{formatNumber(u.monthlyApiRequests)}</dd>
          <dt>Request limit</dt><dd>{formatNumber(u.request.perMinute)} per minute for each key</dd>
          <dt>Largest event</dt><dd>{formatBytes(u.request.maxEventBytes)}</dd>
          <dt>Largest batch</dt><dd>{u.request.maxBatch} events</dd>
        </dl><p className="text-muted mt-3">Checks by the restore worker are not counted. <Link to="/docs/rate-limits">More about limits</Link></p></div></Panel>
      </div>
    )}</QueryView>
  );
}

export const Team = () => <WithOrganization title="Team" text="Administrators manage every project and key in the organization. To give someone access to one project only, open that project's Team tab.">{(org) => <TeamBody org={org} />}</WithOrganization>;
function TeamBody({ org }) {
  const { user } = useAuth();
  const toast = useToast();
  const query = useGet(`/organizations/${org.id}/members`);
  const projects = useGet('/projects');
  const [removing, setRemoving] = useState(null);
  const invite = useZodForm(z.object({ email: rules.email }), { email: '' });
  const rename = useZodForm(z.object({ name: rules.name }), { name: org.name });
  const remove = useAct((m) => (m.invitation ? api.delete(`/organizations/${org.id}/invitations/${m.id}`) : api.delete(`/organizations/${org.id}/members/${m.id}`)), { success: 'Access was removed', onSuccess: () => setRemoving(null) });
  const isOwner = org.role === 'owner';
  return (
    <div className="sections">
      <Panel title="Organization"><form className="panel-body form-stack" style={{ maxWidth: 460 }} noValidate onSubmit={rename.submit(async (v) => { await api.patch(`/organizations/${org.id}`, v); toast.success('The organization was renamed'); projects.refetch(); })}><FormError form={rename} /><Field form={rename} name="name" label="Name" /><div><Button type="submit" variant="outline" disabled={rename.busy || !rename.formState.isDirty}>Save name</Button></div></form></Panel>
      <Panel title="Administrators">
        <QueryView query={query}>{({ members, invitations }) => (
          <DataTable caption="Administrators" rows={[...members, ...invitations.map((i) => ({ ...i, invitation: true, name: i.email, role: 'Invited' }))]} columns={[
            { label: 'Person', render: (m) => <><strong style={{ fontWeight: 600 }}>{m.name}</strong><span className="sub">{m.invitation ? `Invitation expires ${formatDate(m.expiresAt)}` : m.email}</span></> },
            { label: 'Role', render: (m) => ({ owner: 'Owner', admin: 'Administrator' }[m.role] || m.role) },
            { label: 'Remove', hideLabel: true, right: true, render: (m) => m.role !== 'owner' && (isOwner || m.id === user.id) && <Button size="sm" variant="outline" onClick={() => setRemoving(m)}>{m.id === user.id ? 'Leave' : 'Remove'}</Button> },
          ]} />
        )}</QueryView>
        {isOwner && (
          <form className="panel-body" style={{ borderTop: '1px solid var(--line)' }} noValidate onSubmit={invite.submit(async (v) => {
            const { data } = await api.post(`/organizations/${org.id}/members`, v);
            toast.success(data.emailStatus === 'queued' ? `Invitation sent to ${v.email}` : 'Invitation created. No email was sent, because SMTP is not configured'); invite.reset(); query.refetch();
          })}>
            <FormError form={invite} /><div className="row-flex" style={{ alignItems: 'flex-end' }}><div style={{ flex: '1 1 260px', maxWidth: 400 }}><Field form={invite} name="email" type="email" label="Invite an administrator" placeholder="name@company.com" /></div><Button type="submit" disabled={invite.busy}>Send invitation</Button></div>
          </form>
        )}
      </Panel>
      <Panel title="Project teams" text="Open a project to manage its own members."><QueryView query={projects} empty={<div className="panel-body text-muted">No projects yet.</div>}>{(list) => <ul className="list">{list.map((p) => <li key={p.id} className="list-row"><Link to={`/app/projects/${p.id}/team`} style={{ color: 'var(--ink)', fontWeight: 550 }}>{p.name}</Link><span className="text-muted">You are {p.role === 'owner' ? 'an owner' : `a ${p.role}`}</span></li>)}</ul>}</QueryView></Panel>
      <ConfirmDialog show={Boolean(removing)} title="Remove access" confirmLabel="Remove" tone="danger" busy={remove.isPending} onClose={() => setRemoving(null)} onConfirm={() => remove.mutate(removing)}>{removing?.name} will no longer have access to this organization's projects.</ConfirmDialog>
    </div>
  );
}

export const Billing = () => <WithOrganization title="Billing">{(org) => <BillingBody org={org} />}</WithOrganization>;
function BillingBody({ org }) {
  const billing = useGet('/billing', { organizationId: org.id });
  const plans = useGet('/plans');
  const [target, setTarget] = useState(null);
  const change = useAct(() => api.post('/billing/plan', { organizationId: org.id, planKey: target.key }), { success: 'The plan was changed. No payment was taken', onSuccess: () => setTarget(null) });
  return (
    <QueryView query={billing}>{(b) => (
      <div className="sections">
        {b.mode === 'development'
          ? <Note tone="warn"><strong>Payments are not active.</strong> No payment provider is connected. On this development server you can switch plans to try their limits, and nothing is charged.</Note>
          : <Note tone="warn"><strong>Online payments are not available yet.</strong> <Link to="/contact">Contact us</Link> to change your plan.</Note>}
        <QueryView query={plans}>{(list) => (
          <PlanGrid plans={list} current={b.planKey} action={(plan) => (
            plan.key === b.planKey ? <Button variant="outline" disabled>Current plan</Button>
              : plan.price?.amount === null || b.mode !== 'development' ? <Link className="btn btn-outline" to="/contact">Contact us</Link>
                : <Button variant="outline" disabled={!b.canManage} onClick={() => setTarget(plan)}>Switch to {plan.name}</Button>
          )} />
        )}</QueryView>
        {!b.canManage && <p className="text-muted">Only the organization owner can change the plan.</p>}
        <Panel title="Invoices"><div className="panel-body text-muted">There are no invoices, because no payments have been taken.</div></Panel>
        <ConfirmDialog show={Boolean(target)} title={`Switch to ${target?.name}`} confirmLabel="Switch plan" busy={change.isPending} onClose={() => setTarget(null)} onConfirm={() => change.mutate()}>The new limits apply immediately. This is development mode, so nothing is charged.</ConfirmDialog>
      </div>
    )}</QueryView>
  );
}
