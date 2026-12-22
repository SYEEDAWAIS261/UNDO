import { useState } from 'react';
import { Button, Modal } from 'react-bootstrap';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Empty, QueryView } from '../../components/Feedback.jsx';
import { BarList, DailyChart } from '../../components/Charts.jsx';
import { DataTable, FilterSelect, Pager, Time, useFilters } from '../../components/Lists.jsx';
import { DemoChip, Status } from '../../components/Status.jsx';
import { formatBytes, formatDate, formatNumber, plural, sentence } from '../../utils/format.js';
import { Field, FormError, useZodForm } from '../../components/Forms.jsx';
import { useToast } from '../../contexts/ToastContext.jsx';

/** Clear wording for what the reset endpoint can answer. Anything else shows the server's message. */
const RESET_MESSAGES = {
  FORBIDDEN: 'You no longer have administrator access. Reload the page.',
  OWN_ACCOUNT: 'You cannot reset your own two-factor authentication here. Use the command line on the server.',
  TWO_FACTOR_NOT_ENABLED: 'Two-factor authentication is already off for this user.',
  NOT_FOUND: 'This user no longer exists.',
  // The code field was hidden because this page loaded before two-factor authentication was turned on.
  CODE_NOW_NEEDED: 'Your account now uses two-factor authentication, so this also needs your authentication code. Reload the page and try again.',
};

/**
 * Resets someone's two-factor authentication. The administrator confirms with their password, and with
 * their own authenticator code when they use two-factor authentication. A recovery code is never asked for.
 */
function ResetTwoFactorDialog({ target, needsCode, onClose, onDone }) {
  const toast = useToast();
  const schema = z.object({
    password: z.string().min(1, 'Enter your password'),
    code: needsCode ? z.string().trim().regex(/^\d{3} ?\d{3}$/, 'Enter the 6-digit code from your authenticator app') : z.string().optional(),
  });
  const form = useZodForm(schema, { password: '', code: '' });
  const reset = async ({ password, code }) => {
    try {
      const { data } = await api.post(`/admin/users/${target.id}/two-factor/reset`, { password, ...(needsCode ? { code: code.replace(/\s/g, '') } : {}) });
      toast.success(`Two-factor authentication was reset for ${target.name}. ${plural(data.sessionsEnded, 'session')} ended`);
      onDone();
    } catch (error) {
      if (error.code === 'WRONG_PASSWORD') { form.setError('password', { message: error.message }); return; }
      if (error.code === 'TWO_FACTOR_CODE_REQUIRED' && !needsCode) { form.setError('root', { message: RESET_MESSAGES.CODE_NOW_NEEDED }); return; }
      if (['INVALID_CODE', 'TWO_FACTOR_CODE_REQUIRED'].includes(error.code)) { form.setValue('code', ''); form.setError('code', { message: error.message }); return; }
      // Someone else reset it meanwhile: say so, and show the list as it is now.
      if (error.code === 'TWO_FACTOR_NOT_ENABLED') { toast.error(RESET_MESSAGES.TWO_FACTOR_NOT_ENABLED); onDone(); return; }
      throw Object.assign(new Error(RESET_MESSAGES[error.code] || error.message), { details: error.details });
    }
  };
  const close = () => { if (!form.busy) { form.reset(); onClose(); } };
  return (
    <Modal show onHide={close} backdrop={form.busy ? 'static' : true} keyboard={!form.busy} centered aria-labelledby="reset-2fa-title">
      <form noValidate onSubmit={form.submit(reset)}>
        <Modal.Header closeButton={!form.busy}><Modal.Title id="reset-2fa-title" as="h2">Reset two-factor authentication</Modal.Title></Modal.Header>
        <Modal.Body>
          <div className="form-stack">
            <div><strong style={{ fontWeight: 600 }}>{target.name}</strong><span className="sub">{target.email}</span></div>
            <p className="mb-0">This removes their authenticator app and all their recovery codes, and signs them out everywhere. They can then sign in with their password alone, and should turn two-factor authentication on again. They are told by email.</p>
            <p className="mb-0">Only do this when you are sure who asked for it.</p>
            <FormError form={form} />
            <Field form={form} name="password" label="Your password" type="password" autoComplete="current-password" autoFocus />
            {needsCode && <Field form={form} name="code" label="Your authentication code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} hint="From your own authenticator app. Recovery codes cannot be used here." />}
          </div>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="outline" onClick={close} disabled={form.busy}>Keep as is</Button>
          <Button type="submit" variant="danger" disabled={form.busy}>{form.busy ? 'Resetting…' : 'Reset two-factor authentication'}</Button>
        </Modal.Footer>
      </form>
    </Modal>
  );
}

export function AdminOverview() {
  const overview = useGet('/admin/overview');
  const health = useGet('/admin/health', {}, { refetchInterval: 15_000 });
  return (
    <>
      <PageHead title="Platform overview">Figures and system state only. Customer records are not visible here, and every page you open is logged.</PageHead>
      <div className="sections">
        <QueryView query={overview}>{(d) => (
          <>
            <div className="figures">{[['Users', d.totals.users], ['Organizations', d.totals.organizations], ['Projects', d.totals.projects], ['Events', d.totals.events], ['Restores', d.totals.recoveries], ['Active incidents', d.totals.activeIncidents], ['Unconfirmed events', d.totals.unconfirmedEvents]].map(([l, v]) => <div key={l}><dl className="m-0"><dt>{l}</dt><dd className="num">{formatNumber(v)}</dd></dl></div>)}</div>
            <div className="halves"><DailyChart short title="Events per day" text="Last 14 days" data={d.daily} series={[{ key: 'events', name: 'Events', color: '#33405c' }]} /><DailyChart short title="API requests per day" text="Last 14 days" data={d.daily} series={[{ key: 'apiRequests', name: 'Requests', color: '#33405c' }]} /></div>
            <Panel title="Organizations by plan"><div className="panel-body"><BarList rows={d.subscriptions.map((s) => ({ key: s.planKey, label: sentence(s.planKey), value: s.count }))} /></div></Panel>
          </>
        )}</QueryView>
        <Panel title="System health"><QueryView query={health}>{(h) => (
          <div className="panel-body"><dl className="facts">
            <dt>Database</dt><dd>Answers in {h.databaseLatencyMs} ms{h.transactions ? ', transactions available' : ', no transactions (not a replica set)'}</dd>
            <dt>Background jobs</dt><dd>{h.jobs.queued} waiting, {h.jobs.running} running, {h.jobs.dead} failed</dd>
            <dt>Oldest waiting job</dt><dd>{h.oldestWaitingJobSeconds ? plural(h.oldestWaitingJobSeconds, 'second') : 'None overdue'}</dd>
            <dt>Job workers</dt><dd>{h.workers?.length ? <>{h.workers.filter((w) => w.up).length} of {h.workers.length} reporting, last report {plural(h.workerLastSeenSeconds, 'second')} ago{h.workers.some((w) => !w.up) && <span className="text-danger">. A worker stopped reporting</span>}</> : <span className="text-danger">No worker has reported. Background jobs and restores do not run</span>}</dd>
            <dt>Email</dt><dd>{h.email.configured ? `Configured, ${h.email.failed} failed` : 'Not configured. Emails are not sent'}</dd>
            <dt>Payments</dt><dd>{sentence(h.payments)}</dd>
            <dt>Process</dt><dd>Node.js {h.nodeVersion}, {h.memoryMb} MB, up {plural(Math.floor(h.uptimeSeconds / 60), 'minute')}</dd>
            <dt>Environment</dt><dd>{sentence(h.environment)}</dd>
          </dl></div>
        )}</QueryView></Panel>
      </div>
    </>
  );
}

function SearchBox({ f, set, label }) {
  const [q, setQ] = useState(f.q || '');
  return <form className="filters" onSubmit={(e) => { e.preventDefault(); set({ q: q.trim() }); }}><label className="grow">{label}<input type="search" className="form-control" value={q} onChange={(e) => { setQ(e.target.value); if (!e.target.value) set({ q: '' }); }} /></label><Button type="submit" variant="outline">Search</Button></form>;
}

export function AdminUsers() {
  const { user: me } = useAuth();
  const [f, set] = useFilters();
  const query = useGet('/admin/users', { q: f.q, page: f.page }, { keep: true });
  const [pending, setPending] = useState(null);
  const update = useAct(() => api.patch(`/admin/users/${pending.user.id}`, pending.body), { success: 'The user was updated', onSuccess: () => setPending(null) });
  const [resetting, setResetting] = useState(null);
  return (
    <>
      <PageHead title="Users" /><SearchBox f={f} set={set} label="Name or email" />
      <div className="panel"><QueryView query={query} empty={<Empty title="No users found" />}>{(rows, meta) => <><DataTable caption="Users" rows={rows} columns={[
        { label: 'User', render: (u) => <><strong style={{ fontWeight: 600 }}>{u.name}</strong> <DemoChip show={u.isDemo} /><span className="sub">{u.email}{u.emailVerified ? '' : ' (not confirmed)'}</span></> },
        { label: 'Role', render: (u) => (u.platformRole === 'admin' ? 'Platform administrator' : 'User') }, { label: 'Status', render: (u) => <Status type="account" value={u.status} /> },
        { label: 'Two-factor', render: (u) => <Status type="twoFactor" value={u.twoFactorEnabled ? 'on' : 'off'} /> },
        { label: 'Last sign-in', render: (u) => <Time value={u.lastLoginAt} /> }, { label: 'Joined', render: (u) => formatDate(u.createdAt) },
        { label: 'Actions', hideLabel: true, right: true, render: (u) => u.id !== me.id && <span className="row-flex justify-content-end"><Button size="sm" variant="outline" onClick={() => setPending({ user: u, body: { platformRole: u.platformRole === 'admin' ? 'user' : 'admin' }, title: u.platformRole === 'admin' ? 'Remove administrator role' : 'Make administrator' })}>{u.platformRole === 'admin' ? 'Remove admin' : 'Make admin'}</Button><Button size="sm" variant={u.status === 'active' ? 'outline-danger' : 'outline'} onClick={() => setPending({ user: u, body: { status: u.status === 'active' ? 'suspended' : 'active' }, title: u.status === 'active' ? 'Suspend user' : 'Reactivate user' })}>{u.status === 'active' ? 'Suspend' : 'Reactivate'}</Button>{u.twoFactorEnabled && <Button size="sm" variant="outline-danger" onClick={() => setResetting(u)}>Reset two-factor</Button>}</span> },
      ]} /><Pager meta={meta} onPage={(page) => set({ page })} /></>}</QueryView></div>
      <ConfirmDialog show={Boolean(pending)} title={pending?.title} confirmLabel={pending?.title} tone={pending?.body.status === 'suspended' ? 'danger' : 'primary'} busy={update.isPending} onClose={() => setPending(null)} onConfirm={() => update.mutate()}>{pending?.user.name} ({pending?.user.email}){pending?.body.status === 'suspended' && ' is signed out and cannot sign in until reactivated. Their connected applications keep working.'}</ConfirmDialog>
      {resetting && <ResetTwoFactorDialog target={resetting} needsCode={Boolean(me.twoFactorEnabled)} onClose={() => setResetting(null)} onDone={() => { setResetting(null); query.refetch(); }} />}
    </>
  );
}

export function AdminProjects() {
  const [f, set] = useFilters();
  const query = useGet('/admin/projects', { q: f.q, page: f.page }, { keep: true });
  const [pending, setPending] = useState(null);
  const suspend = pending?.status === 'active';
  const update = useAct(() => api.patch(`/admin/projects/${pending.id}`, { status: suspend ? 'suspended' : 'active' }), { success: 'The project was updated', onSuccess: () => setPending(null) });
  return (
    <>
      <PageHead title="Projects">Metadata only. History and records stay private to the customer.</PageHead><SearchBox f={f} set={set} label="Project name or ID" />
      <div className="panel"><QueryView query={query} empty={<Empty title="No projects found" />}>{(rows, meta) => <><DataTable caption="Projects" rows={rows} columns={[
        { label: 'Project', render: (p) => <><strong style={{ fontWeight: 600 }}>{p.name}</strong> <DemoChip show={p.isDemo} /><span className="sub mono">{p.id}</span></> }, { label: 'Organization', render: (p) => p.organization }, { label: 'Environment', render: (p) => sentence(p.environment) },
        { label: 'Events', right: true, render: (p) => formatNumber(p.events) }, { label: 'Stored', right: true, render: (p) => formatBytes(p.storageBytes) }, { label: 'Connection', render: (p) => <Status type="connection" value={p.connectionStatus} /> }, { label: 'Status', render: (p) => <Status type="account" value={p.status} /> },
        { label: 'Actions', hideLabel: true, right: true, render: (p) => <Button size="sm" variant={p.status === 'active' ? 'outline-danger' : 'outline'} onClick={() => setPending(p)}>{p.status === 'active' ? 'Suspend' : 'Reactivate'}</Button> },
      ]} /><Pager meta={meta} onPage={(page) => set({ page })} /></>}</QueryView></div>
      <ConfirmDialog show={Boolean(pending)} title={suspend ? 'Suspend project' : 'Reactivate project'} confirmLabel={suspend ? 'Suspend project' : 'Reactivate project'} tone={suspend ? 'danger' : 'primary'} busy={update.isPending} onClose={() => setPending(null)} onConfirm={() => update.mutate()}>{suspend ? `Requests signed with keys of "${pending?.name}" will be refused.` : `Keys of "${pending?.name}" will work again.`}</ConfirmDialog>
    </>
  );
}

export function AdminJobs() {
  const [f, set] = useFilters({ status: 'dead' });
  const query = useGet('/admin/jobs', { status: f.status, page: f.page }, { keep: true, refetchInterval: 10_000 });
  const retry = useAct((id) => api.post(`/admin/jobs/${id}/retry`), { success: 'The job will run again' });
  return (
    <>
      <PageHead title="Background jobs">Emails, webhook deliveries, detection and clean-up. Successful jobs are removed after 7 days.</PageHead>
      <div className="filters"><FilterSelect label="Status" value={f.status} onChange={(status) => set({ status })} options={[['dead', 'Failed'], ['queued', 'Waiting'], ['running', 'Running'], ['succeeded', 'Done']]} /></div>
      <div className="panel"><QueryView query={query} empty={<Empty title={f.status === 'dead' ? 'No failed jobs' : 'No jobs here'} />}>{(rows, meta) => <><DataTable caption="Jobs" rows={rows} columns={[
        { label: 'Job', render: (j) => <><span className="mono">{j.type}</span>{j.lastError && <span className="sub">{j.lastError}</span>}</> }, { label: 'Status', render: (j) => <Status type="job" value={j.status} /> }, { label: 'Attempts', render: (j) => `${j.attempts} of ${j.maxAttempts}` }, { label: 'Created', render: (j) => <Time value={j.createdAt} /> },
        { label: 'Actions', hideLabel: true, right: true, render: (j) => j.status === 'dead' && <Button size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate(j.id)}>Run again</Button> },
      ]} /><Pager meta={meta} onPage={(page) => set({ page })} /></>}</QueryView></div>
    </>
  );
}

export function AdminAudit() {
  const [f, set] = useFilters({ category: 'security' });
  const query = useGet('/admin/audit', { category: f.category, page: f.page, limit: 30 }, { keep: true });
  return (
    <>
      <PageHead title="Security log" />
      <div className="filters"><FilterSelect label="Show" value={f.category} onChange={(category) => set({ category })} options={[['security', 'Security events'], ['admin', 'Administrator activity']]} /></div>
      <div className="panel"><QueryView query={query} empty={<Empty title="No entries" />}>{(rows, meta) => <><DataTable caption="Log entries" rows={rows} columns={[{ label: 'Event', render: (r) => <span className="mono">{r.action}</span> }, { label: 'By', render: (r) => r.actor || 'Unknown' }, { label: 'Target', render: (r) => r.target && <span className="mono">{r.target}</span> }, { label: 'Address', render: (r) => r.ip }, { label: 'When', render: (r) => formatDate(r.createdAt) }]} /><Pager meta={meta} onPage={(page) => set({ page })} /></>}</QueryView></div>
    </>
  );
}

export function AdminMessages() {
  const [f, set] = useFilters();
  const query = useGet('/admin/messages', { page: f.page }, { keep: true });
  const handled = useAct((id) => api.post(`/admin/messages/${id}/handled`), { success: 'Marked as handled' });
  return (
    <>
      <PageHead title="Messages">Sent with the contact form.</PageHead>
      <div className="panel"><QueryView query={query} empty={<Empty title="No messages" />}>{(rows, meta) => <><ul className="list">{rows.map((m) => <li key={m.id}><div className="list-row" style={{ alignItems: 'flex-start' }}><div><strong style={{ fontWeight: 600 }}>{m.name}</strong> <a href={`mailto:${m.email}`}>{m.email}</a><span className="sub">{sentence(m.topic)}, {formatDate(m.createdAt)}</span></div>{m.handledAt ? <Status type="job" value="succeeded" /> : <Button size="sm" variant="outline" disabled={handled.isPending} onClick={() => handled.mutate(m.id)}>Mark as handled</Button>}</div><p className="mt-2" style={{ whiteSpace: 'pre-wrap' }}>{m.message}</p></li>)}</ul><Pager meta={meta} onPage={(page) => set({ page })} /></>}</QueryView></div>
    </>
  );
}
