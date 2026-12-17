import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Modal } from 'react-bootstrap';
import Add from '@mui/icons-material/Add';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, CopyButton, Empty, QueryView, SecretsDialog } from '../../components/Feedback.jsx';
import { Field, FormError, useZodForm } from '../../components/Forms.jsx';
import { DataTable, Time } from '../../components/Lists.jsx';
import { Status } from '../../components/Status.jsx';
import { formatDate, plural } from '../../utils/format.js';
import { credentialSecrets } from './CreateProject.jsx';
import { useProject } from './ProjectLayout.jsx';

const GRACE = [['0', 'Stop it immediately'], ['60', 'Keep it for 1 hour'], ['1440', 'Keep it for 24 hours'], ['10080', 'Keep it for 7 days']];

export default function Credentials() {
  const { project } = useProject();
  const path = `/projects/${project.id}/credentials`;
  const client = useQueryClient();
  const query = useGet(path);
  const [creating, setCreating] = useState(false);
  const [rotating, setRotating] = useState(null);
  const [revoking, setRevoking] = useState(null);
  const [grace, setGrace] = useState('1440');
  const [secret, setSecret] = useState(null);
  const form = useZodForm(z.object({ name: z.string().trim().min(1, 'Enter a name').max(60), expiresInDays: z.string() }), { name: '', expiresInDays: '' });
  const rotate = useAct(() => api.post(`${path}/rotate`, { credentialId: rotating.id, graceMinutes: Number(grace) }), { onSuccess: (d) => { setRotating(null); setSecret(d.credential); } });
  const revoke = useAct(() => api.delete(`${path}/${revoking.id}`), { success: 'The key was revoked', onSuccess: () => setRevoking(null) });
  return (
    <>
      <Panel title="API keys" text="Keys sign every request from your backend. The secret is stored encrypted and shown only once." actions={<Button onClick={() => setCreating(true)}><Add />New key</Button>}>
        <QueryView query={query} empty={<Empty title="No keys">Create a key to connect your application.</Empty>}>{(rows) => (
          <DataTable caption="API keys" rows={rows} columns={[
            { label: 'Name', render: (c) => <><strong style={{ fontWeight: 600 }}>{c.name}</strong><span className="sub">Created {formatDate(c.createdAt)}</span></> },
            { label: 'Public key', render: (c) => <span className="d-inline-flex align-items-center"><code style={{ overflowWrap: 'anywhere' }}>{c.publicKey}</code><CopyButton value={c.publicKey} label="Copy public key" /></span> },
            { label: 'Secret', render: (c) => <code className="nowrap">undo_sk_…{c.secretLast4}</code> },
            { label: 'Last used', render: (c) => <><Time value={c.lastUsedAt} /><span className="sub">{plural(c.useCount, 'request')}</span></> },
            { label: 'Status', render: (c) => <><Status type="credential" value={c.status} />{c.status === 'active' && c.expiresAt && <span className="sub">Until {formatDate(c.expiresAt)}</span>}</> },
            { label: 'Actions', hideLabel: true, right: true, render: (c) => c.status === 'active' && <span className="row-flex justify-content-end flex-nowrap"><Button size="sm" variant="outline" onClick={() => setRotating(c)}>Rotate</Button><Button size="sm" variant="outline-danger" onClick={() => setRevoking(c)}>Revoke</Button></span> },
          ]} />
        )}</QueryView>
      </Panel>
      <p className="text-muted mt-3">Never put a secret key in browser or mobile code. <Link to="/docs/security">Security guide</Link></p>

      <Modal show={creating} onHide={() => setCreating(false)} centered aria-labelledby="new-key"><form noValidate onSubmit={form.submit(async (v) => { const { data } = await api.post(path, { name: v.name, expiresInDays: v.expiresInDays ? Number(v.expiresInDays) : null }); client.invalidateQueries(); form.reset(); setCreating(false); setSecret(data); })}>
        <Modal.Header closeButton><Modal.Title id="new-key" as="h2">New API key</Modal.Title></Modal.Header>
        <Modal.Body className="form-stack"><FormError form={form} /><Field form={form} name="name" label="Name" placeholder="Production server" autoFocus /><Field form={form} name="expiresInDays" label="Expires" as="select"><option value="">Never</option><option value="30">After 30 days</option><option value="90">After 90 days</option><option value="365">After one year</option></Field></Modal.Body>
        <Modal.Footer><Button variant="outline" onClick={() => setCreating(false)}>Cancel</Button><Button type="submit" disabled={form.busy}>{form.busy ? 'Creating…' : 'Create key'}</Button></Modal.Footer>
      </form></Modal>
      <ConfirmDialog show={Boolean(rotating)} title={`Rotate "${rotating?.name}"`} confirmLabel="Create new key" busy={rotate.isPending} onClose={() => setRotating(null)} onConfirm={() => rotate.mutate()}>
        <p>You get a new key to put on your server.</p><label className="form-label mt-3" htmlFor="grace">The old key</label><select id="grace" className="form-select" value={grace} onChange={(e) => setGrace(e.target.value)}>{GRACE.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
      </ConfirmDialog>
      <ConfirmDialog show={Boolean(revoking)} title={`Revoke "${revoking?.name}"`} confirmLabel="Revoke key" tone="danger" busy={revoke.isPending} onClose={() => setRevoking(null)} onConfirm={() => revoke.mutate()}>Applications that use this key stop recording changes immediately. A revoked key cannot be turned on again.</ConfirmDialog>
      {secret && <SecretsDialog show title={`New key: ${secret.name}`} secrets={credentialSecrets(secret)} onClose={() => setSecret(null)} />}
    </>
  );
}
