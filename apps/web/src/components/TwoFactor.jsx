import { useCallback, useEffect, useState } from 'react';
import { Button, Modal } from 'react-bootstrap';
import { z } from 'zod';
import { useToast } from '../contexts/ToastContext.jsx';
import { Note } from './Feedback.jsx';
import { Field, FormError, useZodForm } from './Forms.jsx';
import { api } from '../services/api.js';

/*
 * Pieces shared by every screen that asks for a second factor, and the one place recovery codes are
 * shown. Codes live only in component state while they are shown: never in the query cache, the
 * browser's storage or the address bar.
 */

const SIX_DIGITS = /^\d{3} ?\d{3}$/;
/** 16 letters and digits, with or without dashes and spaces. The server reads look-alikes. */
const RECOVERY = /^[0-9A-Za-z]{16}$/;

/** Form fields for a second factor: `method` says which one the person chose. */
export const factorDefaults = { method: 'code', code: '', recoveryCode: '' };
export const factorFields = { method: z.enum(['code', 'recovery']), code: z.string().optional(), recoveryCode: z.string().optional() };
export function checkFactor(values, ctx) {
  if (values.method === 'recovery') {
    if (!RECOVERY.test((values.recoveryCode || '').replace(/[\s-]/g, ''))) ctx.addIssue({ code: 'custom', path: ['recoveryCode'], message: 'Enter a recovery code: 16 letters and digits' });
  } else if (!SIX_DIGITS.test((values.code || '').trim())) {
    ctx.addIssue({ code: 'custom', path: ['code'], message: 'Enter the 6-digit code from your app' });
  }
}
/** What the API expects: exactly one of `code` and `recoveryCode`. */
export const factorBody = (values) => (values.method === 'recovery'
  ? { recoveryCode: values.recoveryCode.trim() }
  : { code: values.code.replace(/\s/g, '') });

/** The code field, and where allowed, a switch to a recovery code. */
export function SecondFactorFields({ form, allowRecovery = true, autoFocus = false }) {
  const method = allowRecovery ? form.watch('method') : 'code';
  const toggle = () => {
    form.setValue('method', method === 'recovery' ? 'code' : 'recovery');
    form.setValue('code', '');
    form.setValue('recoveryCode', '');
    form.clearErrors();
  };
  return (
    <>
      {method === 'recovery'
        ? <Field key="recovery" form={form} name="recoveryCode" label="Recovery code" autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={24} hint="One of the codes you saved when you turned on two-factor authentication. Each works once." autoFocus={autoFocus} />
        : <Field key="code" form={form} name="code" label="Authentication code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} autoFocus={autoFocus} />}
      {allowRecovery && (
        <button type="button" className="btn btn-link p-0 align-self-start" onClick={toggle}>
          {method === 'recovery' ? 'Use a code from your authenticator app' : 'Use a recovery code instead'}
        </button>
      )}
    </>
  );
}

/**
 * Shows new recovery codes once. It closes only after the person confirms they saved them, and the
 * codes are dropped from memory when it closes.
 */
export function RecoveryCodesDialog({ codes, onDone }) {
  const toast = useToast();
  const [saved, setSaved] = useState(false);
  useEffect(() => { setSaved(false); }, [codes]);
  const text = codes ? `UNDO recovery codes\nEach code works once. Keep them somewhere safe.\n\n${codes.join('\n')}\n` : '';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('The recovery codes were copied');
    } catch {
      toast.error('Copying is not possible here. Download the codes or write them down');
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: 'undo-recovery-codes.txt' });
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };
  return (
    <Modal show={Boolean(codes)} backdrop="static" keyboard={false} centered aria-labelledby="recovery-codes-title">
      <Modal.Header><Modal.Title id="recovery-codes-title" as="h2">Save your recovery codes</Modal.Title></Modal.Header>
      <Modal.Body>
        <div className="form-stack">
          <Note tone="warn">If you lose your phone, a recovery code lets you sign in. Each code works once. They are shown only now: keep them somewhere safe, such as a password manager.</Note>
          <ol className="recovery-codes mono" aria-label="Recovery codes" data-testid="recovery-codes">
            {codes?.map((code) => <li key={code}>{code}</li>)}
          </ol>
          <div className="row-flex flex-wrap">
            <Button variant="outline" onClick={copy}>Copy codes</Button>
            <Button variant="outline" onClick={download}>Download as a file</Button>
          </div>
          <div className="form-check">
            <input className="form-check-input" type="checkbox" id="recovery-codes-saved" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            <label className="form-check-label" htmlFor="recovery-codes-saved">I have saved these codes</label>
          </div>
        </div>
      </Modal.Body>
      <Modal.Footer><Button disabled={!saved} onClick={onDone}>Done</Button></Modal.Footer>
    </Modal>
  );
}

// ---------------------------------------------------------------- step-up

/** The error an action ends with when the person closes the step-up dialog. It is never shown as a failure. */
const cancelled = () => Object.assign(new Error('No code was entered, so nothing was done'), { code: 'STEP_UP_CANCELLED', cancelled: true });

/** True while a step-up from this session still counts, with a little time to spare for the request. */
export const isFresh = (stepUp) => Boolean(stepUp?.freshUntil && new Date(stepUp.freshUntil).getTime() - Date.now() > 10_000);

/**
 * Asks for a new code from the authenticator app (step-up). Only an authenticator code: recovery
 * codes are never accepted here. The code lives only in this form's state and is cleared when it closes.
 */
export function StepUpDialog({ show, onVerified, onCancel }) {
  const form = useZodForm(z.object({ code: z.string().trim().regex(/^\d{3} ?\d{3}$/, 'Enter the 6-digit code from your app') }), { code: '' });
  const verify = async ({ code }) => {
    try {
      await api.post('/me/two-factor/verify', { code: code.replace(/\s/g, '') });
    } catch (error) {
      if (error.code === 'INVALID_CODE') { form.setValue('code', ''); form.setError('code', { message: error.message }); return; }
      throw error;
    }
    form.reset({ code: '' });
    onVerified();
  };
  const close = () => { if (!form.busy) { form.reset({ code: '' }); onCancel(); } };
  return (
    <Modal show={show} onHide={close} backdrop={form.busy ? 'static' : true} keyboard={!form.busy} centered aria-labelledby="step-up-title">
      <form noValidate onSubmit={form.submit(verify)}>
        <Modal.Header closeButton={!form.busy}><Modal.Title id="step-up-title" as="h2">Confirm with your authenticator app</Modal.Title></Modal.Header>
        <Modal.Body>
          <div className="form-stack">
            <p className="mb-0">This project asks for a new code from your authenticator app before this step. The code then counts for a few minutes in this browser.</p>
            <FormError form={form} />
            <Field form={form} name="code" label="Authentication code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} autoFocus hint="Recovery codes cannot be used here." />
          </div>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="outline" onClick={close} disabled={form.busy}>Cancel</Button>
          <Button type="submit" disabled={form.busy}>{form.busy ? 'Checking…' : 'Confirm'}</Button>
        </Modal.Footer>
      </form>
    </Modal>
  );
}

/**
 * Runs actions that may need a fresh step-up. `run(action, { stepUp })` asks first when the page
 * already knows a code is needed (`stepUp` as the API describes it), and asks once more if the server
 * still answers STEP_UP_REQUIRED, for example because the last code ran out meanwhile. `asking` lets a
 * page hide its own dialog while this one is open. Render `dialog` once on the page.
 */
export function useStepUp() {
  const [pending, setPending] = useState(null);
  const ask = useCallback(() => new Promise((resolve, reject) => { setPending({ resolve, reject }); }), []);
  const run = useCallback(async (action, { stepUp } = {}) => {
    if (stepUp?.required && !isFresh(stepUp)) await ask();
    try {
      return await action();
    } catch (error) {
      if (error.code !== 'STEP_UP_REQUIRED') throw error;
      await ask();
      return action();
    }
  }, [ask]);
  const dialog = (
    <StepUpDialog
      show={Boolean(pending)}
      onVerified={() => { pending?.resolve(); setPending(null); }}
      onCancel={() => { pending?.reject(cancelled()); setPending(null); }}
    />
  );
  return { run, ask, asking: Boolean(pending), dialog };
}
