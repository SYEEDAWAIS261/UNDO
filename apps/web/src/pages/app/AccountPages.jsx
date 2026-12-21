import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast } from '../../contexts/ToastContext.jsx';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, Empty, Note, QueryView } from '../../components/Feedback.jsx';
import { Field, FormError, PASSWORD_HINT, rules, useZodForm } from '../../components/Forms.jsx';
import { Pager, Time, useFilters } from '../../components/Lists.jsx';
import { DemoChip } from '../../components/Status.jsx';
import { formatDate } from '../../utils/format.js';

const ZONES = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') || [])].filter((z2, i, a) => a.indexOf(z2) === i);

export function Profile() {
  const { user, setUser } = useAuth();
  const toast = useToast();
  const form = useZodForm(z.object({ name: rules.name, timezone: z.string() }), { name: user.name, timezone: user.preferences.timezone });
  const resend = useAct(() => api.post('/auth/resend-verification'), { success: (r) => (r.verificationEmail === 'queued' ? 'A new link is on its way' : 'A new link was created. No email was sent, because SMTP is not configured') });
  return (
    <>
      <PageHead title="Profile" />
      <div className="sections" style={{ maxWidth: 640 }}>
        {!user.emailVerified && <Note tone="warn">Your email address is not confirmed. <button type="button" className="btn btn-link p-0 align-baseline" style={{ color: 'inherit' }} disabled={resend.isPending} onClick={() => resend.mutate()}>Send the link again</button></Note>}
        <Panel title="Your details">
          <form className="panel-body form-stack" noValidate onSubmit={form.submit(async (v) => { const { data } = await api.patch('/me', v); setUser(data); form.reset(v); toast.success('Your profile was saved'); })}>
            <FormError form={form} />
            <Field form={form} name="name" label="Full name" autoComplete="name" />
            <div><div className="form-label">Email address</div><div>{user.email}</div></div>
            <Field form={form} name="timezone" label="Time zone" as="select" hint="UTC shows times in your browser's time zone.">{ZONES.map((zone) => <option key={zone}>{zone}</option>)}</Field>
            <div><Button type="submit" disabled={form.busy || !form.formState.isDirty}>{form.busy ? 'Saving…' : 'Save profile'}</Button></div>
          </form>
        </Panel>
        <p className="text-muted">Member since {formatDate(user.createdAt)}. Password, sessions and account deletion are on the <Link to="/app/security">security page</Link>.</p>
      </div>
    </>
  );
}

const deviceName = (ua = '') => {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Unknown browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'unknown system';
  return `${browser} on ${os}`;
};

export function Security() {
  const { user, clear } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const sessions = useGet('/me/sessions');
  const [dialog, setDialog] = useState(null);
  const [password, setPassword] = useState('');
  const form = useZodForm(z.object({ currentPassword: z.string().min(1, 'Enter your current password'), newPassword: rules.password, confirm: z.string() }).refine((v) => v.newPassword === v.confirm, { path: ['confirm'], message: 'The passwords do not match' }), { currentPassword: '', newPassword: '', confirm: '' });
  const end = useAct((id) => api.delete(`/me/sessions/${id}`), { success: 'The session was ended' });
  const leave = { leaves: true, onSuccess: () => { clear(); navigate('/login'); } };
  const endAll = useAct(() => api.post('/auth/logout-all'), leave);
  const remove = useAct((confirm) => api.post('/me/delete', { password, confirm }), leave);
  return (
    <>
      <PageHead title="Account security" />
      <div className="sections" style={{ maxWidth: 760 }}>
        <Panel title="Change password" text="Other devices are signed out.">
          <form className="panel-body form-stack" style={{ maxWidth: 440 }} noValidate onSubmit={form.submit(async ({ currentPassword, newPassword }) => { await api.post('/me/password', { currentPassword, newPassword }); form.reset(); sessions.refetch(); toast.success('Your password was changed'); })}>
            <FormError form={form} />
            <Field form={form} name="currentPassword" label="Current password" type="password" autoComplete="current-password" />
            <Field form={form} name="newPassword" label="New password" type="password" autoComplete="new-password" hint={PASSWORD_HINT} />
            <Field form={form} name="confirm" label="Confirm new password" type="password" autoComplete="new-password" />
            <div><Button type="submit" disabled={form.busy}>{form.busy ? 'Saving…' : 'Change password'}</Button></div>
          </form>
        </Panel>
        <TwoFactorPanel onEnabled={() => sessions.refetch()} />
        <Panel title="Active sessions" actions={<Button size="sm" variant="outline" onClick={() => setDialog('all')}>Sign out everywhere</Button>}>
          <QueryView query={sessions}>{(list) => <ul className="list">{list.map((s) => <li key={s.id} className="list-row"><div><strong style={{ fontWeight: 600 }}>{deviceName(s.userAgent)}</strong>{s.current && <span className="chip ms-2">This device</span>}<span className="sub">{s.ip}, last used <Time value={s.lastUsedAt} /></span></div>{!s.current && <Button size="sm" variant="outline" disabled={end.isPending} onClick={() => end.mutate(s.id)}>End session</Button>}</li>)}</ul>}</QueryView>
        </Panel>
        <Panel title="Delete account" className="panel-danger"><div className="panel-body"><p>Deletes your account, the organizations you own and all their projects. Connected applications lose access immediately.</p><Button className="mt-3" variant="outline-danger" onClick={() => setDialog('delete')}>Delete account</Button></div></Panel>
      </div>
      <ConfirmDialog show={dialog === 'all'} title="Sign out everywhere" confirmLabel="Sign out everywhere" busy={endAll.isPending} onClose={() => setDialog(null)} onConfirm={() => endAll.mutate()}>Every device, including this one, has to sign in again.</ConfirmDialog>
      <ConfirmDialog show={dialog === 'delete'} title="Delete account" confirmLabel="Delete account" tone="danger" confirmText={user.email} busy={remove.isPending || !password} onClose={() => { setDialog(null); setPassword(''); }} onConfirm={(typed) => remove.mutate(typed)}>
        <p>This cannot be undone.</p><label className="form-label mt-3" htmlFor="delete-password">Your password</label><input id="delete-password" type="password" className="form-control" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </ConfirmDialog>
    </>
  );
}

/** The key in groups of four, as authenticator apps show it and people type it. */
const groupKey = (key) => key.match(/.{1,4}/g).join(' ');

function QrImage({ text }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let live = true;
    QRCode.toDataURL(text, { margin: 1, width: 192, errorCorrectionLevel: 'M' }).then((url) => { if (live) setSrc(url); }, () => setSrc(null));
    return () => { live = false; };
  }, [text]);
  return src ? <img src={src} width={192} height={192} alt="QR code to add UNDO to your authenticator app" style={{ imageRendering: 'pixelated' }} /> : <div style={{ width: 192, height: 192 }} />;
}

function TwoFactorPanel({ onEnabled }) {
  const { reload } = useAuth();
  const toast = useToast();
  const status = useGet('/me/two-factor');
  const [setup, setSetup] = useState(null); // { secret, otpauthUrl } while turning it on
  const [asking, setAsking] = useState(false);
  const passwordForm = useZodForm(z.object({ password: z.string().min(1, 'Enter your password') }), { password: '' });
  const codeForm = useZodForm(z.object({ code: z.string().trim().regex(/^\d{3} ?\d{3}$/, 'Enter the 6-digit code from your app') }), { code: '' });
  const stop = () => { setSetup(null); setAsking(false); passwordForm.reset(); codeForm.reset(); };

  const start = async ({ password }) => {
    const { data } = await api.post('/me/two-factor/setup', { password });
    passwordForm.reset();
    setSetup(data);
  };
  const confirm = async ({ code }) => {
    await api.post('/me/two-factor/confirm', { code: code.replace(/\s/g, '') });
    stop();
    await Promise.all([status.refetch(), reload()]);
    onEnabled();
    toast.success('Two-factor authentication is on');
  };

  return (
    <Panel title="Two-factor authentication" text="Signing in also needs a code from an authenticator app on your phone.">
      <div className="panel-body">
        <QueryView query={status}>{(s) => (s.enabled ? (
          <Note tone="good">On since <Time value={s.enabledAt} />. Signing in asks for a code from your authenticator app.</Note>
        ) : setup ? (
          <div className="form-stack" style={{ maxWidth: 520 }}>
            <p>1. Scan this code with an authenticator app, such as Google Authenticator, Microsoft Authenticator or 1Password.</p>
            <QrImage text={setup.otpauthUrl} />
            <p className="mb-0">Cannot scan it? Enter this key in the app instead:</p>
            <code className="d-block" style={{ fontSize: '1.05rem', letterSpacing: '0.05em', userSelect: 'all' }} data-testid="two-factor-key">{groupKey(setup.secret)}</code>
            <p className="mb-0 mt-2">2. Enter the 6-digit code the app shows.</p>
            <form className="form-stack" noValidate onSubmit={codeForm.submit(confirm)}>
              <FormError form={codeForm} />
              <Field form={codeForm} name="code" label="Authentication code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} />
              <div className="row-flex"><Button type="submit" disabled={codeForm.busy}>{codeForm.busy ? 'Checking…' : 'Turn on'}</Button><Button variant="outline" onClick={stop}>Cancel</Button></div>
            </form>
            <Note>Other devices are signed out when it is turned on.</Note>
          </div>
        ) : asking ? (
          <form className="form-stack" style={{ maxWidth: 440 }} noValidate onSubmit={passwordForm.submit(start)}>
            <FormError form={passwordForm} />
            <Field form={passwordForm} name="password" label="Your password" type="password" autoComplete="current-password" autoFocus />
            <div className="row-flex"><Button type="submit" disabled={passwordForm.busy}>{passwordForm.busy ? 'Checking…' : 'Continue'}</Button><Button variant="outline" onClick={stop}>Cancel</Button></div>
          </form>
        ) : (
          <><p>Off. Anyone with your password can sign in.</p><Button onClick={() => setAsking(true)}>Turn on two-factor authentication</Button></>
        ))}</QueryView>
      </div>
    </Panel>
  );
}

const TYPES = [
  ['incident.opened', 'Incidents', 'A detection rule was triggered'], ['recovery.requested', 'Restore requests', 'Someone asked you to approve a restore'], ['recovery.succeeded', 'Completed restores', 'A restore was written and verified'],
  ['recovery.failed', 'Failed restores', 'A restore failed or hit a conflict'], ['credential.changed', 'API keys', 'A key was created, rotated or revoked'], ['usage.warning', 'Usage limits', 'You reach 80% or 100% of your plan'],
  ['project.connection', 'Connections', 'A project receives its first request'], ['team.invited', 'Invitations', 'Someone invites you to a project'],
];

export function NotificationsPage() {
  const { user, setUser } = useAuth();
  const [f, set] = useFilters();
  const query = useGet('/notifications', { page: f.page, unread: f.unread, limit: 15 }, { keep: true, refetchInterval: 15_000 });
  const readAll = useAct(() => api.post('/notifications/read-all'), { success: 'All notifications were marked as read' });
  const read = useAct((id) => api.post(`/notifications/${id}/read`));
  const save = useAct((notifications) => api.patch('/me', { notifications }), { onSuccess: (data) => setUser(data) });
  const prefs = user.preferences.notifications;
  const changing = save.isPending ? save.variables : {};
  const value = (type, channel) => (changing[type] || prefs[type])?.[channel] !== false;
  const toggle = (type, channel) => save.mutate({ [type]: { inApp: value(type, 'inApp'), email: value(type, 'email'), [channel]: !value(type, channel) } });
  return (
    <>
      <PageHead title="Notifications" actions={<Button variant="outline" disabled={!query.meta?.unreadCount || readAll.isPending} onClick={() => readAll.mutate()}>Mark all as read</Button>} />
      <div className="split">
        <Panel title={f.unread ? 'Unread' : 'All'} actions={<Button size="sm" variant="outline" onClick={() => set({ unread: f.unread ? '' : 'true' })}>{f.unread ? 'Show all' : 'Show unread only'}</Button>}>
          <QueryView query={query} empty={<Empty title="You are up to date">Incidents, restore requests and key changes appear here.</Empty>}>{(list, meta) => (
            <><ul className="list">{list.map((n) => (
              <li key={n.id} className="list-row" style={{ alignItems: 'flex-start' }}>
                <div>{n.link ? <Link to={n.link} style={{ color: 'var(--ink)', fontWeight: n.readAt ? 500 : 650 }} onClick={() => !n.readAt && read.mutate(n.id)}>{n.title}</Link> : <span style={{ fontWeight: n.readAt ? 500 : 650 }}>{n.title}</span>}{n.body && <span className="sub">{n.body}</span>}<span className="sub"><Time value={n.createdAt} /> <DemoChip show={n.isDemo} /></span></div>
                {!n.readAt && <Button size="sm" variant="outline" onClick={() => read.mutate(n.id)}>Mark as read</Button>}
              </li>
            ))}</ul><Pager meta={meta} onPage={(page) => set({ page })} /></>
          )}</QueryView>
        </Panel>
        <Panel title="What you receive">
          <div className="table-wrap"><table className="data-table"><thead><tr><th>About</th><th>In app</th><th>Email</th></tr></thead><tbody>{TYPES.map(([type, label, text]) => (
            <tr key={type}><td><strong style={{ fontWeight: 600 }}>{label}</strong><span className="sub">{text}</span></td>{['inApp', 'email'].map((c) => <td key={c}><input type="checkbox" className="form-check-input" aria-label={`${label}: ${c === 'inApp' ? 'in app' : 'email'}`} checked={value(type, c)} disabled={save.isPending} onChange={() => toggle(type, c)} /></td>)}</tr>
          ))}</tbody></table></div>
        </Panel>
      </div>
    </>
  );
}
