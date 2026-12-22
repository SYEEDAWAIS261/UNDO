import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useGet } from '../../hooks/useApi.js';
import { useTitle } from '../../components/Layout.jsx';
import { Logo, TrackGraphic } from '../../components/Brand.jsx';
import { Loading, Note, QueryView } from '../../components/Feedback.jsx';
import { Check, Field, FormError, PASSWORD_HINT, rules, useZodForm } from '../../components/Forms.jsx';
import { formatDate } from '../../utils/format.js';
import { useToast } from '../../contexts/ToastContext.jsx';
import { SecondFactorFields, checkFactor, factorBody, factorDefaults, factorFields } from '../../components/TwoFactor.jsx';

function AuthFrame({ title, text, children, alt }) {
  useTitle(title);
  return (
    <div className="auth-page">
      <aside className="auth-side"><Link to="/" aria-label="UNDO home"><Logo light size={30} /></Link><div><TrackGraphic light /><p className="mt-4">Never lose your work again.</p></div><small>Your digital safety net.</small></aside>
      <main className="auth-main"><div className="auth-box">
        <Link to="/" className="auth-mobile" aria-label="UNDO home"><Logo /></Link>
        <h1>{title}</h1>
        {text && <p className="lead-text">{text}</p>}
        {children}
        {alt && <p className="alt">{alt}</p>}
      </div></main>
    </div>
  );
}

/** In development, emails are stored locally. This says so instead of pretending to send them. */
function EmailStatus({ status, devOutbox }) {
  if (status === 'queued') return null;
  return <Note tone="warn">No email was sent, because this server has no SMTP settings. {devOutbox ? <>Open the <Link to="/dev/outbox">development outbox</Link> to use the link.</> : 'Ask the administrator to configure email.'}</Note>;
}

export function Login() {
  const { user, ready, login } = useAuth();
  const { state } = useLocation();
  const [challenge, setChallenge] = useState(null);
  const form = useZodForm(z.object({ email: rules.email, password: z.string().min(1, 'Enter your password') }), { email: '', password: '' });
  if (ready && user) return <Navigate to={state?.from || '/app'} replace />;
  if (challenge) return <LoginCode challenge={challenge} onRestart={(message) => { setChallenge(null); form.reset(); if (message) form.setError('root', { message }); }} />;
  const signIn = async (values) => {
    const result = await login(values);
    if (result?.twoFactorRequired) setChallenge(result.challenge);
  };
  return (
    <AuthFrame title="Sign in" text="Open your projects and their history." alt={<>New to UNDO? <Link to="/register">Create an account</Link></>}>
      <form className="form-stack" noValidate onSubmit={form.submit(signIn)}>
        <FormError form={form} />
        <Field form={form} name="email" label="Email address" type="email" autoComplete="email" autoFocus />
        <Field form={form} name="password" label="Password" type="password" autoComplete="current-password" />
        <div><Link to="/forgot-password">Forgot your password?</Link></div>
        <Button type="submit" disabled={form.busy}>{form.busy ? 'Signing in…' : 'Sign in'}</Button>
      </form>
    </AuthFrame>
  );
}

/** The second step of signing in: a code from the authenticator app, or a recovery code. */
function LoginCode({ challenge, onRestart }) {
  const { loginWithCode } = useAuth();
  const toast = useToast();
  const form = useZodForm(z.object(factorFields).superRefine(checkFactor), factorDefaults);
  const recovery = form.watch('method') === 'recovery';
  const send = async (values) => {
    try {
      const { recoveryCodesLeft } = await loginWithCode({ challenge, ...factorBody(values) });
      if (recoveryCodesLeft !== undefined && recoveryCodesLeft !== null) {
        toast.success(recoveryCodesLeft === 0
          ? 'You signed in with your last recovery code. Create new codes under Account security now'
          : `You signed in with a recovery code. ${recoveryCodesLeft} left: create new codes under Account security when you have your app`);
      }
    } catch (error) {
      // The challenge is used up or expired: back to the password, with the reason.
      if (error.code === 'CHALLENGE_ENDED') { onRestart(error.message); return; }
      form.reset({ ...factorDefaults, method: values.method }, { keepErrors: false });
      const left = error.details?.attemptsLeft;
      if (error.code === 'INVALID_CODE' && Number.isInteger(left)) {
        form.setError('root', { message: `${error.message}. ${left} ${left === 1 ? 'try' : 'tries'} left.` });
        return;
      }
      throw error;
    }
  };
  return (
    <AuthFrame title="Enter your code" text={recovery ? 'Enter one of the recovery codes you saved. Each code works once.' : 'Open your authenticator app and enter the 6-digit code for UNDO.'} alt={<button type="button" className="btn btn-link p-0 align-baseline" onClick={() => onRestart()}>Use a different account</button>}>
      <form className="form-stack" noValidate onSubmit={form.submit(send)}>
        <FormError form={form} />
        <SecondFactorFields form={form} autoFocus />
        <Button type="submit" disabled={form.busy}>{form.busy ? 'Checking…' : 'Sign in'}</Button>
      </form>
    </AuthFrame>
  );
}

const registerSchema = z.object({ name: rules.name, email: rules.email, password: rules.password, confirmPassword: z.string(), acceptTerms: z.literal(true, 'Accept the terms to continue') })
  .refine((v) => v.password === v.confirmPassword, { path: ['confirmPassword'], message: 'The passwords do not match' });

export function Register() {
  const { user, ready } = useAuth();
  const [done, setDone] = useState(null);
  const form = useZodForm(registerSchema, { name: '', email: '', password: '', confirmPassword: '', acceptTerms: false });
  if (ready && user) return <Navigate to="/app" replace />;
  if (done) {
    return (
      <AuthFrame title="Your account is ready" text={<>Confirm <strong>{done.user.email}</strong> to create your first project.</>}>
        <div className="form-stack">
          {done.verificationEmail === 'queued' && <Note tone="good">We are sending you a link. It works for 48 hours.</Note>}
          <EmailStatus status={done.verificationEmail} devOutbox={done.devOutbox} />
          <Link className="btn btn-primary" to="/login">Sign in</Link>
        </div>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title="Create your account" text="Free for one project. No card needed." alt={<>Already registered? <Link to="/login">Sign in</Link></>}>
      <form className="form-stack" noValidate onSubmit={form.submit(async (v) => setDone((await api.post('/auth/register', v)).data))}>
        <FormError form={form} />
        <Field form={form} name="name" label="Full name" autoComplete="name" />
        <Field form={form} name="email" label="Email address" type="email" autoComplete="email" />
        <Field form={form} name="password" label="Password" type="password" autoComplete="new-password" hint={PASSWORD_HINT} />
        <Field form={form} name="confirmPassword" label="Confirm password" type="password" autoComplete="new-password" />
        <Check form={form} name="acceptTerms" label={<>I accept the <Link to="/terms" target="_blank">terms of service</Link> and the <Link to="/privacy" target="_blank">privacy policy</Link></>} />
        <Button type="submit" disabled={form.busy}>{form.busy ? 'Creating account…' : 'Create account'}</Button>
      </form>
    </AuthFrame>
  );
}

export function ForgotPassword() {
  const [sent, setSent] = useState(false);
  const { data: site } = useGet('/site');
  const form = useZodForm(z.object({ email: rules.email }), { email: '' });
  return (
    <AuthFrame title="Reset your password" text={sent ? undefined : 'We will send you a link to choose a new one.'} alt={<Link to="/login">Back to sign in</Link>}>
      {sent ? (
        <div className="form-stack mt-3"><Note tone="good">If an account uses this address, a reset link is on its way. It works for one hour.</Note>{site?.devOutbox && <EmailStatus status="not_sent" devOutbox />}</div>
      ) : (
        <form className="form-stack" noValidate onSubmit={form.submit(async (v) => { await api.post('/auth/forgot-password', v); setSent(true); })}>
          <FormError form={form} />
          <Field form={form} name="email" label="Email address" type="email" autoComplete="email" autoFocus />
          <Button type="submit" disabled={form.busy}>{form.busy ? 'Sending…' : 'Send reset link'}</Button>
        </form>
      )}
    </AuthFrame>
  );
}

export function ResetPassword() {
  const [params] = useSearchParams();
  const [done, setDone] = useState(false);
  const form = useZodForm(z.object({ password: rules.password, confirm: z.string() }).refine((v) => v.password === v.confirm, { path: ['confirm'], message: 'The passwords do not match' }), { password: '', confirm: '' });
  const token = params.get('token');
  if (!token) return <AuthFrame title="This link is incomplete"><div className="form-stack mt-3"><Note tone="bad">Open the full link from your email, or request a new one.</Note><Link className="btn btn-primary" to="/forgot-password">Request a new link</Link></div></AuthFrame>;
  if (done) return <AuthFrame title="Password changed"><div className="form-stack mt-3"><Note tone="good">You were signed out on every device.</Note><Link className="btn btn-primary" to="/login">Sign in</Link></div></AuthFrame>;
  return (
    <AuthFrame title="Choose a new password">
      <form className="form-stack mt-3" noValidate onSubmit={form.submit(async ({ password }) => { await api.post('/auth/reset-password', { token, password }); setDone(true); })}>
        <FormError form={form} />
        <Field form={form} name="password" label="New password" type="password" autoComplete="new-password" hint={PASSWORD_HINT} />
        <Field form={form} name="confirm" label="Confirm new password" type="password" autoComplete="new-password" />
        <Button type="submit" disabled={form.busy}>{form.busy ? 'Saving…' : 'Save new password'}</Button>
      </form>
    </AuthFrame>
  );
}

/** Runs a single-use token once, also when React mounts the page twice in development. */
function useOnce(run) {
  const started = useRef(false);
  const [state, setState] = useState({ status: 'working' });
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    run().then((data) => setState({ status: 'done', data }), (error) => setState({ status: 'failed', error }));
  }, [run]);
  return state;
}

export function VerifyEmail() {
  const [params] = useSearchParams();
  const { user, reload } = useAuth();
  const [run] = useState(() => async () => { await api.post('/auth/verify-email', { token: params.get('token') || '' }); });
  const { status, error } = useOnce(run);
  useEffect(() => { if (status === 'done' && user && !user.emailVerified) reload(); }, [status, user, reload]);
  return (
    <AuthFrame title={{ working: 'Confirming your email address', done: 'Email address confirmed', failed: 'This link did not work' }[status]}>
      {status === 'working' && <Loading rows={2} />}
      {status === 'done' && <div className="form-stack mt-3"><Note tone="good">You can now create projects.</Note><Link className="btn btn-primary" to={user ? '/app/projects/new' : '/login'}>{user ? 'Create a project' : 'Sign in'}</Link></div>}
      {status === 'failed' && <div className="form-stack mt-3"><Note tone="bad">{error.message}</Note><Link className="btn btn-primary" to={user ? '/app/profile' : '/login'}>{user ? 'Send a new link from your profile' : 'Sign in to get a new link'}</Link></div>}
    </AuthFrame>
  );
}

export function AcceptInvitation() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user, logout, reload } = useAuth();
  const [state, setState] = useState({});
  const accept = async () => {
    setState({ busy: true });
    try {
      const { data } = await api.post('/invitations/accept', { token: params.get('token') || '' });
      await reload();
      navigate(data.projectId ? `/app/projects/${data.projectId}` : '/app/projects');
    } catch (error) { setState({ error }); }
  };
  return (
    <AuthFrame title="Accept your invitation" text={<>You are signed in as <strong>{user.email}</strong>.</>}>
      <div className="form-stack">
        {state.error && <Note tone="bad">{state.error.message}</Note>}
        <Button onClick={accept} disabled={state.busy}>{state.busy ? 'Joining…' : 'Join'}</Button>
        <Button variant="outline" onClick={logout}>Use another account</Button>
      </div>
    </AuthFrame>
  );
}

/** Only works when the API runs in development without SMTP. */
export function DevOutbox() {
  useTitle('Development outbox');
  const query = useGet('/dev/outbox', {}, { refetchInterval: 4000, retry: false });
  const linkify = (text) => text.split(/(https?:\/\/\S+)/).map((part, i) => (/^https?:/.test(part) ? <a key={i} href={part}>{part}</a> : part));
  return (
    <div className="simple-page"><div className="wrap">
      <h1>Development outbox</h1>
      <p className="intro">This server has no SMTP settings, so these emails were never sent. This page does not exist in production.</p>
      {query.error?.status === 404 ? <Note>The outbox is turned off, because email is configured or the server runs in production.</Note> : (
        <div className="panel"><QueryView query={query} empty={<div className="panel-body">No emails yet.</div>}>{(items) => (
          <ul className="list">{items.map((m) => <li key={m.id}><strong>{m.subject}</strong><span className="sub">To {m.to}, {formatDate(m.createdAt)}</span><div className="mt-2" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{linkify(m.text || '')}</div></li>)}</ul>
        )}</QueryView></div>
      )}
    </div></div>
  );
}
