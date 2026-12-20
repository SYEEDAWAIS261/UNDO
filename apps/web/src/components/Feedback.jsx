import { useState } from 'react';
import { Button, Modal } from 'react-bootstrap';
import Skeleton from '@mui/material/Skeleton';
import Info from '@mui/icons-material/InfoOutlined';
import Warning from '@mui/icons-material/WarningAmberOutlined';
import ErrorIcon from '@mui/icons-material/ErrorOutlined';
import CheckCircle from '@mui/icons-material/CheckCircleOutlined';
import ContentCopy from '@mui/icons-material/ContentCopyOutlined';
import Check from '@mui/icons-material/Check';
import Tooltip from '@mui/material/Tooltip';
import { TrackGraphic } from './Brand.jsx';

const NOTE_ICON = { info: Info, warn: Warning, bad: ErrorIcon, good: CheckCircle };

export function Note({ tone = 'info', children, className = '' }) {
  const Icon = NOTE_ICON[tone];
  return <div className={`note-box ${tone} ${className}`} role={tone === 'bad' ? 'alert' : undefined}><Icon aria-hidden="true" /><div>{children}</div></div>;
}

export function Empty({ title, children, actions }) {
  return (
    <div className="empty">
      <TrackGraphic />
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {actions && <div className="row-flex">{actions}</div>}
    </div>
  );
}

export function Loading({ rows = 5, height = 22 }) {
  return (
    <div className="panel-body" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => <Skeleton key={i} animation="wave" height={height} width={`${95 - ((i * 17) % 40)}%`} sx={{ my: 1 }} />)}
    </div>
  );
}

export function LoadError({ error, onRetry }) {
  return (
    <div className="panel-body">
      <Note tone="bad">
        {error.message}{' '}
        {onRetry && <button type="button" className="btn btn-link p-0 align-baseline" style={{ color: 'inherit', display: 'inline' }} onClick={() => onRetry()}>Try again</button>}
      </Note>
    </div>
  );
}

/** Shows loading, error and empty states so pages only describe their content. */
export function QueryView({ query, empty, isEmpty = (d) => Array.isArray(d) && !d.length, rows, children }) {
  if (query.isPending) return <Loading rows={rows} />;
  if (query.error) return <LoadError error={query.error} onRetry={query.refetch} />;
  if (empty && isEmpty(query.data)) return empty;
  return children(query.data, query.meta);
}

export function CopyButton({ value, label = 'Copy' }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { setCopied(false); }
  };
  return (
    <Tooltip title={copied ? 'Copied' : label}>
      <button type="button" className="icon-btn" aria-label={copied ? 'Copied' : label} onClick={copy}>{copied ? <Check /> : <ContentCopy />}</button>
    </Tooltip>
  );
}

export const CopyField = ({ value, label }) => <div className="secret"><code>{value}</code><CopyButton value={value} label={label} /></div>;

export function CodeBlock({ code }) {
  return <div className="code"><pre tabIndex={0}><code>{code}</code></pre><CopyButton value={code} label="Copy code" /></div>;
}

/** Confirmation dialog. `confirmText` makes the person type something before continuing. */
export function ConfirmDialog({ show, title, children, confirmLabel, tone = 'primary', busy, disabled, confirmText, onConfirm, onClose }) {
  const [typed, setTyped] = useState('');
  const close = () => { setTyped(''); onClose(); };
  return (
    <Modal show={show} onHide={close} centered aria-labelledby="confirm-title">
      <Modal.Header closeButton><Modal.Title id="confirm-title" as="h2">{title}</Modal.Title></Modal.Header>
      <Modal.Body>
        {children}
        {confirmText && (
          <div className="mt-3">
            <label className="form-label" htmlFor="confirm-typed">Type <strong>{confirmText}</strong> to confirm</label>
            <input id="confirm-typed" className="form-control" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </div>
        )}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline" onClick={close}>Keep as is</Button>
        <Button variant={tone} disabled={busy || disabled || (confirmText && typed !== confirmText)} onClick={() => onConfirm(typed)}>{busy ? 'Working…' : confirmLabel}</Button>
      </Modal.Footer>
    </Modal>
  );
}

/** Shows new keys once. Closing needs a deliberate click, because they cannot be shown again. */
export function SecretsDialog({ show, title, secrets, onClose, children }) {
  const env = secrets.map((s) => `${s.env}=${s.value}`).join('\n');
  return (
    <Modal show={show} onHide={onClose} backdrop="static" keyboard={false} centered size="lg" aria-labelledby="secrets-title">
      <Modal.Header><Modal.Title id="secrets-title" as="h2">{title}</Modal.Title></Modal.Header>
      <Modal.Body>
        <div className="form-stack">
          <Note tone="warn">Copy the secret now. It is stored encrypted and cannot be shown again. Keep it on your server, never in browser code.</Note>
          {children}
          {secrets.map((s) => <div key={s.env}><div className="form-label">{s.label}</div><CopyField value={s.value} label={`Copy ${s.label.toLowerCase()}`} /></div>)}
          <div><div className="form-label">As environment variables</div><CodeBlock code={env} /></div>
        </div>
      </Modal.Body>
      <Modal.Footer><Button onClick={onClose}>I have saved the secret</Button></Modal.Footer>
    </Modal>
  );
}
