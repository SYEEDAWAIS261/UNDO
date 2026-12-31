import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Modal } from 'react-bootstrap';
import Add from '@mui/icons-material/Add';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useAct, useGet } from '../../hooks/useApi.js';
import { Panel } from '../../components/Layout.jsx';
import { ConfirmDialog, CopyButton, Empty, Note, QueryView, SecretsDialog } from '../../components/Feedback.jsx';
import { Field, FormError, useZodForm } from '../../components/Forms.jsx';
import { DataTable, Time } from '../../components/Lists.jsx';
import { Status } from '../../components/Status.jsx';
import { formatDate, plural } from '../../utils/format.js';
import { credentialSecrets } from './CreateProject.jsx';
import { useProject } from './ProjectLayout.jsx';
import { useStepUp } from '../../components/TwoFactor.jsx';

const GRACE = [['0', 'Stop it immediately'], ['60', 'Keep it for 1 hour'], ['1440', 'Keep it for 24 hours'], ['10080', 'Keep it for 7 days']];

/** The permission sets offered for a new key. The scopes themselves come from the API. */
const PRESETS = [
  { value: 'connector', label: 'Application connector (recommended)', text: 'Lets your application record changes and apply approved restores. It cannot read history or start restores.', v2Text: 'Lets the connector register itself, record changes, send snapshots and apply approved restores. It cannot read history or start restores.' },
  { value: 'developer', label: 'Developer', text: 'Also reads history, requests restores and reports incidents, for your own scripts and tools. It cannot approve restores.' },
  { value: 'custom', label: 'Custom', text: 'Choose each permission yourself.' },
];

/** v1 keys work with the current SDK. v2 keys work only with protocol v2 connectors. */
const KINDS = [
  { value: 'legacy', label: 'For the current SDK (protocol v1)', text: 'Works with the UNDO SDK and webhooks you use today.' },
  { value: 'single_instance', label: 'For one protocol v2 connector', text: 'Works only with a protocol v2 connector. Its first registration ties it to that one installation.' },
  { value: 'multi_instance', label: 'For a hosted runtime (protocol v2)', text: 'Registers up to a set number of installations of the connectors you list. Needs a confirmed authenticator code.' },
];

/** The API takes v1 permission names in `scopes` and the protocol v2 ones in `connectorScopes`. */
const splitScopes = (list, catalog) => {
  const v2Only = new Set((catalog?.v2?.scopes || []).map((s) => s.name));
  const connector = list.filter((s) => v2Only.has(s));
  const v1 = list.filter((s) => !v2Only.has(s));
  return { ...(v1.length ? { scopes: v1 } : {}), ...(connector.length ? { connectorScopes: connector } : {}) };
};

/** Every permission the catalog knows: the v1 ones and, for v2 keys, the protocol v2 ones. */
const scopeCatalog = (catalog, v2) => (catalog ? { scopes: [...catalog.scopes, ...(v2 ? catalog.v2?.scopes || [] : [])] } : null);
/** Names of a key's permissions, from the catalog the API sends with the list. */
const labelsOf = (scopes, catalog) => scopes.map((s) => [...(catalog?.scopes || []), ...(catalog?.v2?.scopes || [])].find((c) => c.name === s)?.label || s);

const STATE_TEXT = { pending: 'Waiting for its first registration', bound: 'Tied to one connector installation', active: 'Registers installations itself' };
function KeyKind({ credential }) {
  if (credential.mode === 'legacy') return <span className="sub">Protocol v1 key</span>;
  const ids = credential.instances?.join(', ');
  if (credential.state === 'revoked') return <span className="sub">Protocol v2 key{ids ? `. It was tied to ${ids}` : ''}</span>;
  return (
    <span className="sub">
      Protocol v2 key. {STATE_TEXT[credential.state] || credential.state}{ids ? `: ${ids}` : ''}
      {credential.mode === 'multi_instance' && ` (up to ${credential.instanceLimit})`}
      {credential.rekey && '. Its first registration may replace the installation key'}
      {credential.replaced && '. Replaced: it keeps its installations until it expires'}
    </span>
  );
}

function Permissions({ credential, catalog }) {
  const denied = credential.lastDenied;
  // One block, so its lines stack in the narrow layout too.
  return (
    <div>
      {credential.legacy
        ? <span>Full access <span className="sub">Created before permissions. Rotate it to choose fewer.</span></span>
        : <span>{labelsOf(credential.scopes, catalog).join(', ')}</span>}
      <KeyKind credential={credential} />
      {denied && <span className="sub text-danger">Refused a request that needs {labelsOf([denied.scope], catalog)[0]}, <Time value={denied.at} /></span>}
    </div>
  );
}

/** One checkbox per permission. `allowed` limits the choice, for a replacement key. */
function ScopeChecks({ catalog, value, onChange, allowed }) {
  const id = useId();
  const shown = catalog.scopes.filter((s) => !allowed || allowed.includes(s.name));
  return (
    <div className="form-stack" role="group" aria-label="Permissions">
      {shown.map((s) => (
        <div className="form-check" key={s.name}>
          <input id={`${id}-${s.name}`} type="checkbox" className="form-check-input" checked={value.includes(s.name)}
            onChange={(e) => onChange(e.target.checked ? [...value, s.name] : value.filter((x) => x !== s.name))} />
          <label className="form-check-label" htmlFor={`${id}-${s.name}`}>{s.label}</label>
          <div className="form-text mt-0">{s.description}</div>
        </div>
      ))}
    </div>
  );
}

function ApproveWarning({ scopes, project }) {
  if (!scopes.includes('restores:approve')) return null;
  return (
    <Note tone="warn" className="mt-3">
      Code with this key can approve the restores it requests, so data is restored without a person looking at it.
      {!project.settings.allowApiApproval && ' This project does not allow API approval yet, so the permission has no effect until an owner turns it on in the settings.'}
    </Note>
  );
}

export default function Credentials() {
  const { project } = useProject();
  const path = `/projects/${project.id}/credentials`;
  const client = useQueryClient();
  const query = useGet(path);
  const catalog = query.meta;
  const [creating, setCreating] = useState(false);
  const [preset, setPreset] = useState('connector');
  const [custom, setCustom] = useState([]);
  const [rotating, setRotating] = useState(null);
  const [keep, setKeep] = useState([]);
  const [revoking, setRevoking] = useState(null);
  const [grace, setGrace] = useState('1440');
  const [secret, setSecret] = useState(null);
  const [kind, setKind] = useState('legacy');
  const [bindTo, setBindTo] = useState('');
  const [rekey, setRekey] = useState(false);
  const [limit, setLimit] = useState('10');
  const [connectorIds, setConnectorIds] = useState('');
  const connectors = useGet(`/projects/${project.id}/connectors`);
  const instances = connectors.data?.instances || [];
  const multiAllowed = Boolean(connectors.data?.policy?.credentials.allowMultiInstance);
  const v2 = kind !== 'legacy';
  const form = useZodForm(z.object({ name: z.string().trim().min(1, 'Enter a name').max(60), expiresInDays: z.string() }), { name: '', expiresInDays: '' });
  const presets = v2 ? { connector: catalog?.v2?.presets.connector } : catalog?.presets;
  const chosen = preset === 'custom' ? custom : presets?.[preset] || [];
  const startRotate = (c) => { setRotating(c); setKeep(c.scopes); };
  // While approvers must step up, a key that can approve is made only after a fresh code.
  const stepUp = useStepUp();
  const rotate = useAct(() => stepUp.run(() => api.post(`${path}/rotate`, { credentialId: rotating.id, graceMinutes: Number(grace), ...splitScopes(keep, catalog) })), { onSuccess: (d) => { setRotating(null); setSecret(d.credential); } });
  const revoke = useAct(() => api.delete(`${path}/${revoking.id}`), { success: 'The key was revoked', onSuccess: () => setRevoking(null) });
  const closeCreate = () => { setCreating(false); setPreset('connector'); setCustom([]); setKind('legacy'); setBindTo(''); setRekey(false); };
  const chooseKind = (value) => { setKind(value); setPreset('connector'); setCustom([]); };
  const v2Fields = () => {
    if (kind === 'single_instance') return bindTo ? { bindTo, ...(rekey ? { rekey: true } : {}) } : {};
    if (kind === 'multi_instance') return { instanceLimit: Number(limit), connectorIds: connectorIds.split(/[\s,]+/).filter(Boolean) };
    return {};
  };
  return (
    <>
      <Panel title="API keys" text="Keys sign every request from your backend. Each key has only the permissions chosen for it. The secret is stored encrypted and shown only once." actions={<Button onClick={() => setCreating(true)}><Add />New key</Button>}>
        <QueryView query={query} empty={<Empty title="No keys">Create a key to connect your application.</Empty>}>{(rows) => (
          <DataTable caption="API keys" rows={rows} columns={[
            { label: 'Name', render: (c) => <><strong style={{ fontWeight: 600 }}>{c.name}</strong><span className="sub">Created {formatDate(c.createdAt)}</span></> },
            { label: 'Public key', render: (c) => <span className="d-inline-flex align-items-center"><code style={{ overflowWrap: 'anywhere' }}>{c.publicKey}</code><CopyButton value={c.publicKey} label="Copy public key" /></span> },
            { label: 'Secret', render: (c) => <code className="nowrap">undo_sk_…{c.secretLast4}</code> },
            { label: 'Permissions', render: (c) => <Permissions credential={c} catalog={catalog} /> },
            { label: 'Last used', render: (c) => <><Time value={c.lastUsedAt} /><span className="sub">{plural(c.useCount, 'request')}</span></> },
            { label: 'Status', render: (c) => <><Status type="credential" value={c.status} />{c.status === 'active' && c.expiresAt && <span className="sub">Until {formatDate(c.expiresAt)}</span>}</> },
            { label: 'Actions', hideLabel: true, right: true, render: (c) => c.status === 'active' && <span className="row-flex justify-content-end flex-nowrap"><Button size="sm" variant="outline" onClick={() => startRotate(c)}>Rotate</Button><Button size="sm" variant="outline-danger" onClick={() => setRevoking(c)}>Revoke</Button></span> },
          ]} />
        )}</QueryView>
      </Panel>
      <p className="text-muted mt-3">Never put a secret key in browser or mobile code. <Link to="/docs/security">Security guide</Link></p>
      <ConnectorInstances project={project} query={connectors} stepUp={stepUp} />

      {stepUp.dialog}
      <Modal show={creating && !stepUp.asking} onHide={closeCreate} centered aria-labelledby="new-key"><form noValidate onSubmit={form.submit(async (v) => {
        if (!chosen.length) throw new Error('Choose at least one permission');
        let data;
        try {
          ({ data } = await stepUp.run(() => api.post(path, { name: v.name, expiresInDays: v.expiresInDays ? Number(v.expiresInDays) : null, ...splitScopes(chosen, catalog), mode: kind, ...v2Fields() })));
        } catch (error) {
          if (error.cancelled) return;
          throw error;
        }
        client.invalidateQueries(); form.reset(); closeCreate(); setSecret(data);
      })}>
        <Modal.Header closeButton><Modal.Title id="new-key" as="h2">New API key</Modal.Title></Modal.Header>
        <Modal.Body className="form-stack">
          <FormError form={form} />
          <Field form={form} name="name" label="Name" placeholder="Production server" autoFocus />
          <Field form={form} name="expiresInDays" label="Expires" as="select"><option value="">Never</option><option value="30">After 30 days</option><option value="90">After 90 days</option><option value="365">After one year</option></Field>
          <fieldset>
            <legend className="form-label fs-6 mb-1">Use</legend>
            <p className="form-text mt-0">Fixed when the key is made.</p>
            {KINDS.filter((k) => k.value !== 'multi_instance' || multiAllowed).map((k) => (
              <div className="form-check" key={k.value}>
                <input id={`kind-${k.value}`} type="radio" name="kind" className="form-check-input" checked={kind === k.value} onChange={() => chooseKind(k.value)} />
                <label className="form-check-label" htmlFor={`kind-${k.value}`}>{k.label}</label>
                <div className="form-text mt-0">{k.text}</div>
              </div>
            ))}
            {kind === 'single_instance' && instances.some((i) => i.status === 'active') && (
              <div className="mt-3">
                <label className="form-label" htmlFor="bind-to">Connector installation</label>
                <select id="bind-to" className="form-select" value={bindTo} onChange={(e) => { setBindTo(e.target.value); if (!e.target.value) setRekey(false); }}>
                  <option value="">A new installation (tied at its first registration)</option>
                  {instances.filter((i) => i.status === 'active').map((i) => <option key={i.id} value={i.id}>{i.displayName || i.connectorId} ({i.id})</option>)}
                </select>
                {bindTo && (
                  <div className="form-check mt-2">
                    <input id="rekey" type="checkbox" className="form-check-input" checked={rekey} onChange={(e) => setRekey(e.target.checked)} />
                    <label className="form-check-label" htmlFor="rekey">The installation lost its installation key</label>
                    <div className="form-text mt-0">Its first registration may present a new installation key, once. Needs a confirmed authenticator code.</div>
                  </div>
                )}
              </div>
            )}
            {kind === 'multi_instance' && (
              <div className="mt-3 form-stack">
                <div>
                  <label className="form-label" htmlFor="instance-limit">Most installations</label>
                  <input id="instance-limit" type="number" min="1" max="100" className="form-control" value={limit} onChange={(e) => setLimit(e.target.value)} />
                </div>
                <div>
                  <label className="form-label" htmlFor="connector-ids">Connectors it may register</label>
                  <input id="connector-ids" className="form-control" placeholder="org.example.shop" value={connectorIds} onChange={(e) => setConnectorIds(e.target.value)} />
                  <div className="form-text">Connector ids, separated by commas or spaces.</div>
                </div>
              </div>
            )}
          </fieldset>
          <fieldset>
            <legend className="form-label fs-6 mb-1">Permissions</legend>
            <p className="form-text mt-0">They cannot be changed later. To change them, rotate the key.</p>
            {PRESETS.filter((p) => !v2 || p.value !== 'developer').map((p) => (
              <div className="form-check" key={p.value}>
                <input id={`preset-${p.value}`} type="radio" name="preset" className="form-check-input" checked={preset === p.value} onChange={() => setPreset(p.value)} />
                <label className="form-check-label" htmlFor={`preset-${p.value}`}>{p.label}</label>
                <div className="form-text mt-0">{v2 && p.v2Text ? p.v2Text : p.text}</div>
              </div>
            ))}
            {preset === 'custom' && catalog && <div className="mt-3"><ScopeChecks catalog={scopeCatalog(catalog, v2)} value={custom} onChange={setCustom} /></div>}
            {preset === 'custom' && !custom.length && <p className="form-text text-danger mt-2">Choose at least one permission.</p>}
            <ApproveWarning scopes={chosen} project={project} />
          </fieldset>
        </Modal.Body>
        <Modal.Footer><Button variant="outline" onClick={closeCreate}>Cancel</Button><Button type="submit" disabled={form.busy || !chosen.length}>{form.busy ? 'Creating…' : 'Create key'}</Button></Modal.Footer>
      </form></Modal>
      <ConfirmDialog show={Boolean(rotating) && !stepUp.asking} title={`Rotate "${rotating?.name}"`} confirmLabel="Create new key" busy={rotate.isPending} disabled={!keep.length} onClose={() => setRotating(null)} onConfirm={() => rotate.mutate()}>
        <p>You get a new key to put on your server.</p><label className="form-label mt-3" htmlFor="grace">The old key</label><select id="grace" className="form-select" value={grace} onChange={(e) => setGrace(e.target.value)}>{GRACE.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
        {rotating && catalog && (
          <div className="mt-3">
            <div className="form-label">Permissions of the new key</div>
            <p className="form-text mt-0">The new key can keep or drop the old key&apos;s permissions, never add any.</p>
            <ScopeChecks catalog={scopeCatalog(catalog, rotating.mode !== 'legacy')} value={keep} onChange={setKeep} allowed={rotating.scopes} />
            {!keep.length && <p className="form-text text-danger mt-2">Keep at least one permission.</p>}
          </div>
        )}
      </ConfirmDialog>
      <ConfirmDialog show={Boolean(revoking)} title={`Revoke "${revoking?.name}"`} confirmLabel="Revoke key" tone="danger" busy={revoke.isPending} onClose={() => setRevoking(null)} onConfirm={() => revoke.mutate()}>Applications that use this key stop recording changes immediately. A revoked key cannot be turned on again.</ConfirmDialog>
      {secret && (
        <SecretsDialog show title={`New key: ${secret.name}`} secrets={credentialSecrets(secret)} onClose={() => setSecret(null)}>
          <p className="mb-0">Permissions: {labelsOf(secret.scopes, catalog).join(', ')}.</p>
        </SecretsDialog>
      )}
    </>
  );
}

const HEALTH = { ok: 'Has an active key', no_credential: 'No active key' };

/** Protocol v2 connector installations and what the server granted each of them. */
function ConnectorInstances({ project, query, stepUp }) {
  const [revoking, setRevoking] = useState(null);
  const base = `/projects/${project.id}/connectors`;
  const revoke = useAct(() => api.post(`${base}/${revoking.id}/revoke`), { success: 'The installation was revoked', onSuccess: () => setRevoking(null) });
  const restore = useAct((id) => stepUp.run(() => api.post(`${base}/${id}/restore`)), { success: 'The installation was restored. Create a key tied to it to connect it again' });
  if (!query.data?.instances.length) return null;
  return (
    <>
      <Panel className="mt-4" title="Protocol v2 connector installations" text="Each installation registered itself with a protocol v2 key. What it may do is the lower of what it declares and the project policy. Nothing is marked as tested until conformance tests exist.">
        <DataTable caption="Connector installations" rows={query.data.instances} columns={[
          { label: 'Connector', render: (i) => <div><strong style={{ fontWeight: 600 }}>{i.displayName || i.connectorId}</strong><span className="sub">{i.connectorId} {i.connectorVersion}</span></div> },
          { label: 'Installation', render: (i) => <span className="d-inline-flex align-items-center"><code>{i.id}</code><CopyButton value={i.id} label="Copy installation id" /></span> },
          { label: 'Resources', render: (i) => <div><span>{i.resources.filter((r) => r.status === 'active').map((r) => r.resource).join(', ') || 'None'}</span><span className="sub">{plural(i.resources.reduce((n, r) => n + r.downgrades.length, 0), 'capability', 'capabilities')} limited by policy</span></div> },
          { label: 'Registered', render: (i) => <div><Time value={i.lastRegisteredAt} /><span className="sub">{plural(i.registrations, 'registration')}, policy revision {i.policyRevision}</span></div> },
          { label: 'Status', render: (i) => <div><Status type="credential" value={i.status === 'revoked' ? 'revoked' : 'active'} /><span className="sub">{HEALTH[i.credential]}</span></div> },
          { label: 'Actions', hideLabel: true, right: true, render: (i) => (i.status === 'active'
            ? <Button size="sm" variant="outline-danger" onClick={() => setRevoking(i)}>Revoke</Button>
            : <Button size="sm" variant="outline" disabled={restore.isPending} onClick={() => restore.mutate(i.id)}>Restore</Button>) },
        ]} />
      </Panel>
      <ConfirmDialog show={Boolean(revoking)} title={`Revoke installation ${revoking?.id}`} confirmLabel="Revoke installation" tone="danger" busy={revoke.isPending} onClose={() => setRevoking(null)} onConfirm={() => revoke.mutate()}>
        No key can act for this installation any more, and its registrations are refused until an owner restores it.
      </ConfirmDialog>
    </>
  );
}

