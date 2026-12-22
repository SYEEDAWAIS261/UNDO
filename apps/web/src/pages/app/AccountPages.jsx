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
import { RecoveryCodesDialog, SecondFactorFields, checkFactor, factorBody, factorDefaults, factorFields } from '../../components/TwoFactor.jsx';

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

/** Changing the password. With two-factor on it also asks for a code or a recovery code. */
function PasswordPanel({ twoFactor, onChanged }) {
  const toast = useToast();
  const base = { currentPassword: z.string().min(1, 'Enter your current password'), newPassword: rules.password, confirm: z.string() };
  const schema = z.object({ ...base, ...factorFields }).superRefine((v, ctx) => {
    if (v.newPassword !== v.confirm) ctx.addIssue({ code: 'custom', path: ['confirm'], message: 'The passwords do not match' });
    if (twoFactor) checkFactor(v, ctx);
  });
  const form = useZodForm(schema, { currentPassword: '', newPassword: '', confirm: '', ...factorDefaults });
  const change = async (values) => {
    await api.post('/me/password', { currentPassword: values.currentPassword, newPassword: values.newPassword, ...(twoFactor ? factorBody(values) : {}) });
    form.reset();
    onChanged();
    toast.success('Your password was changed');
  };
  return (
    <Panel title="Change password" text="Other devices are signed out.">
      <form className="panel-body form-stack" style={{ maxWidth: 440 }} noValidate onSubmit={form.submit(change)}>
        <FormError form={form} />
        <Field form={form} name="currentPassword" label="Current password" type="password" autoComplete="current-password" />
        <Field form={form} name="newPassword" label="New password" type="password" autoComplete="new-password" hint={PASSWORD_HINT} />
        <Field form={form} name="confirm" label="Confirm new password" type="password" autoComplete="new-password" />
        {twoFactor && <SecondFactorFields form={form} />}
        <div><Button type="submit" disabled={form.busy}>{form.busy ? 'Saving…' : 'Change password'}</Button></div>
      </form>
    </Panel>
  );
}

const RECOVERY_TYPED = /^[0-9A-Za-z]{16}$/;
const factorReady = (f) => (f.method === 'recovery' ? RECOVERY_TYPED.test(f.recoveryCode.replace(/[\s-]/g, '')) : /^\d{3} ?\d{3}$/.test(f.code.trim()));

export function Security() {
  const { user, clear } = useAuth();
  const navigate = useNavigate();
  const sessions = useGet('/me/sessions');
  const twoFactorStatus = useGet('/me/two-factor');
  const [dialog, setDialog] = useState(null);
  const [password, setPassword] = useState('');
  const [factor, setFactor] = useState(factorDefaults);
  const twoFactor = user.twoFactorEnabled;
  const end = useAct((id) => api.delete(`/me/sessions/${id}`), { success: 'The session was ended' });
  const leave = { leaves: true, onSuccess: () => { clear(); navigate('/login'); } };
  const endAll = useAct(() => api.post('/auth/logout-all'), leave);
  const remove = useAct((confirm) => api.post('/me/delete', { password, confirm, ...(twoFactor ? factorBody(factor) : {}) }), leave);
  const closeDelete = () => { setDialog(null); setPassword(''); setFactor(factorDefaults); };
  const recovery = factor.method === 'recovery';
  return (
    <>
      <PageHead title="Account security" />
      <div className="sections" style={{ maxWidth: 760 }}>
        <PasswordPanel key={twoFactor ? 'with-code' : 'password-only'} twoFactor={twoFactor} onChanged={() => { sessions.refetch(); if (twoFactor) twoFactorStatus.refetch(); }} />
        <TwoFactorPanel status={twoFactorStatus} onChanged={() => sessions.refetch()} />
        <Panel title="Active sessions" actions={<Button size="sm" variant="outline" onClick={() => setDialog('all')}>Sign out everywhere</Button>}>
          <QueryView query={sessions}>{(list) => <ul className="list">{list.map((s) => <li key={s.id} className="list-row"><div><strong style={{ fontWeight: 600 }}>{deviceName(s.userAgent)}</strong>{s.current && <span className="chip ms-2">This device</span>}<span className="sub">{s.ip}, last used <Time value={s.lastUsedAt} /></span></div>{!s.current && <Button size="sm" variant="outline" disabled={end.isPending} onClick={() => end.mutate(s.id)}>End session</Button>}</li>)}</ul>}</QueryView>
        </Panel>
        <Panel title="Delete account" className="panel-danger"><div className="panel-body"><p>Deletes your account, the organizations you own and all their projects. Connected applications lose access immediately.</p><Button className="mt-3" variant="outline-danger" onClick={() => setDialog('delete')}>Delete account</Button></div></Panel>
      </div>
      <ConfirmDialog show={dialog === 'all'} title="Sign out everywhere" confirmLabel="Sign out everywhere" busy={endAll.isPending} onClose={() => setDialog(null)} onConfirm={() => endAll.mutate()}>Every device, including this one, has to sign in again.</ConfirmDialog>
      <ConfirmDialog show={dialog === 'delete'} title="Delete account" confirmLabel="Delete account" tone="danger" confirmText={user.email} busy={remove.isPending} disabled={!password || (twoFactor && !factorReady(factor))} onClose={closeDelete} onConfirm={(typed) => remove.mutate(typed)}>
        <p>This cannot be undone.</p><label className="form-label mt-3" htmlFor="delete-password">Your password</label><input id="delete-password" type="password" className="form-control" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {twoFactor && (
          <div className="mt-3">
            <label className="form-label" htmlFor="delete-factor">{recovery ? 'Recovery code' : 'Authentication code'}</label>
            <input
              id="delete-factor" className="form-control" autoComplete={recovery ? 'off' : 'one-time-code'} spellCheck={false} inputMode={recovery ? 'text' : 'numeric'} maxLength={recovery ? 24 : 7}
              value={recovery ? factor.recoveryCode : factor.code} onChange={(e) => setFactor({ ...factor, [recovery ? 'recoveryCode' : 'code']: e.target.value })}
            />
            <button type="button" className="btn btn-link p-0 mt-1" onClick={() => setFactor({ ...factorDefaults, method: recovery ? 'code' : 'recovery' })}>{recovery ? 'Use a code from your authenticator app' : 'Use a recovery code instead'}</button>
          </div>
        )}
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

function TwoFactorPanel({ status, onChanged }) {
  const { reload } = useAuth();
  const toast = useToast();
  const [mode, setMode] = useState(null); // 'password' | 'regenerate' | 'disable' while a form is open
  const [setup, setSetup] = useState(null); // { secret, otpauthUrl } while turning it on
  const [codes, setCodes] = useState(null); // new recovery codes, only while their dialog is open
  const passwordForm = useZodForm(z.object({ password: z.string().min(1, 'Enter your password') }), { password: '' });
  const codeForm = useZodForm(z.object({ code: z.string().trim().regex(/^\d{3} ?\d{3}$/, 'Enter the 6-digit code from your app') }), { code: '' });
  const withFactor = z.object({ password: z.string().min(1, 'Enter your password'), ...factorFields }).superRefine(checkFactor);
  const regenerateForm = useZodForm(withFactor, { password: '', ...factorDefaults });
  const disableForm = useZodForm(withFactor, { password: '', ...factorDefaults });
  const stop = () => { setSetup(null); setMode(null); [passwordForm, codeForm, regenerateForm, disableForm].forEach((f) => f.reset()); };
  const refresh = () => Promise.all([status.refetch(), reload()]);

  const start = async ({ password }) => {
    const { data } = await api.post('/me/two-factor/setup', { password });
    passwordForm.reset();
    setSetup(data);
  };
  const confirm = async ({ code }) => {
    const { data } = await api.post('/me/two-factor/confirm', { code: code.replace(/\s/g, '') });
    stop();
    setCodes(data.recoveryCodes);
    await refresh();
    onChanged();
    toast.success('Two-factor authentication is on');
  };
  const regenerate = async ({ password, code }) => {
    const { data } = await api.post('/me/two-factor/recovery-codes', { password, code: code.replace(/\s/g, '') });
    stop();
    setCodes(data.recoveryCodes);
    await status.refetch();
  };
  const disable = async (values) => {
    await api.post('/me/two-factor/disable', { password: values.password, ...factorBody(values) });
    stop();
    await refresh();
    onChanged();
    toast.success('Two-factor authentication is off');
  };

  const cancel = <Button variant="outline" onClick={stop}>Cancel</Button>;
  const enabledView = (s) => (
    <div className="form-stack">
      <Note tone="good">On since <Time value={s.enabledAt} />. Signing in asks for a code from your authenticator app.</Note>
      <p className="mb-0">Recovery codes left: <strong data-testid="recovery-codes-left">{s.recoveryCodesLeft}</strong> of 10</p>
      {s.recoveryCodesLeft <= 2 && (
        <Note tone="warn">{s.recoveryCodesLeft === 0 ? 'You have no recovery codes left.' : `Only ${s.recoveryCodesLeft} recovery code${s.recoveryCodesLeft === 1 ? ' is' : 's are'} left.`} Create new ones so you can still sign in if you lose your phone.</Note>
      )}
      {mode === 'regenerate' ? (
        <form className="form-stack" style={{ maxWidth: 440 }} noValidate onSubmit={regenerateForm.submit(regenerate)}>
          <p className="mb-0">New codes replace all your current ones at once. This needs your authenticator app.</p>
          <FormError form={regenerateForm} />
          <Field form={regenerateForm} name="password" label="Your password" type="password" autoComplete="current-password" autoFocus />
          <SecondFactorFields form={regenerateForm} allowRecovery={false} />
          <div className="row-flex"><Button type="submit" disabled={regenerateForm.busy}>{regenerateForm.busy ? 'Creating…' : 'Create new codes'}</Button>{cancel}</div>
        </form>
      ) : mode === 'disable' ? (
        <form className="form-stack" style={{ maxWidth: 440 }} noValidate onSubmit={disableForm.submit(disable)}>
          <Note tone="warn">Without two-factor authentication, anyone with your password can sign in. Other devices are signed out.</Note>
          <FormError form={disableForm} />
          <Field form={disableForm} name="password" label="Your password" type="password" autoComplete="current-password" autoFocus />
          <SecondFactorFields form={disableForm} />
          <div className="row-flex"><Button type="submit" variant="danger" disabled={disableForm.busy}>{disableForm.busy ? 'Turning off…' : 'Turn off two-factor authentication'}</Button>{cancel}</div>
        </form>
      ) : (
        <div className="row-flex flex-wrap">
          <Button variant="outline" onClick={() => setMode('regenerate')}>Create new recovery codes</Button>
          <Button variant="outline-danger" onClick={() => setMode('disable')}>Turn off</Button>
        </div>
      )}
    </div>
  );

  return (
    <Panel title="Two-factor authentication" text="Signing in also needs a code from an authenticator app on your phone.">
      <div className="panel-body">
        <QueryView query={status}>{(s) => (s.enabled ? enabledView(s) : setup ? (
          <div className="form-stack" style={{ maxWidth: 520 }}>
            <p>1. Scan this code with an authenticator app, such as Google Authenticator, Microsoft Authenticator or 1Password.</p>
            <QrImage text={setup.otpauthUrl} />
            <p className="mb-0">Cannot scan it? Enter this key in the app instead:</p>
            <code className="d-block" style={{ fontSize: '1.05rem', letterSpacing: '0.05em', userSelect: 'all' }} data-testid="two-factor-key">{groupKey(setup.secret)}</code>
            <p className="mb-0 mt-2">2. Enter the 6-digit code the app shows.</p>
            <form className="form-stack" noValidate onSubmit={codeForm.submit(confirm)}>
              <FormError form={codeForm} />
              <Field form={codeForm} name="code" label="Authentication code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} />
              <div className="row-flex"><Button type="submit" disabled={codeForm.busy}>{codeForm.busy ? 'Checking…' : 'Turn on'}</Button>{cancel}</div>
            </form>
            <Note>Other devices are signed out when it is turned on. You then get recovery codes for when you do not have your phone.</Note>
          </div>
        ) : mode === 'password' ? (
          <form className="form-stack" style={{ maxWidth: 440 }} noValidate onSubmit={passwordForm.submit(start)}>
            <FormError form={passwordForm} />
            <Field form={passwordForm} name="password" label="Your password" type="password" autoComplete="current-password" autoFocus />
            <div className="row-flex"><Button type="submit" disabled={passwordForm.busy}>{passwordForm.busy ? 'Checking…' : 'Continue'}</Button>{cancel}</div>
          </form>
        ) : (
          <><p>Off. Anyone with your password can sign in.</p><Button onClick={() => setMode('password')}>Turn on two-factor authentication</Button></>
        ))}</QueryView>
      </div>
      <RecoveryCodesDialog codes={codes} onDone={() => setCodes(null)} />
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
