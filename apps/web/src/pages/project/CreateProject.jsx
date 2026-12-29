import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useGet } from '../../hooks/useApi.js';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { PageHead } from '../../components/Layout.jsx';
import { Note, SecretsDialog } from '../../components/Feedback.jsx';
import { Field, FormError, useZodForm } from '../../components/Forms.jsx';
import { useIdempotencyKey } from '../../utils/idempotency.js';

const schema = z.object({ name: z.string().trim().min(1, 'Enter a project name').max(80, 'Use at most 80 characters'), description: z.string().max(500, 'Use at most 500 characters'), environment: z.string(), integrationType: z.string(), organizationId: z.string().optional() });

export const credentialSecrets = (c) => [
  { label: 'Project ID', env: 'UNDO_PROJECT_ID', value: c.projectId }, { label: 'Public key', env: 'UNDO_PUBLIC_KEY', value: c.publicKey }, { label: 'Secret key', env: 'UNDO_SECRET_KEY', value: c.secretKey },
];

export default function CreateProject() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [created, setCreated] = useState(null);
  const { data: orgs = [] } = useGet('/organizations');
  const form = useZodForm(schema, { name: '', description: '', environment: 'development', integrationType: 'sdk', organizationId: '' });
  const createKey = useIdempotencyKey();
  return (
    <>
      <PageHead title="New project" crumbs={[['Projects', '/app/projects']]} />
      <div style={{ maxWidth: 620 }}>
        {!user.emailVerified && <Note tone="warn" className="mb-4">Confirm your email address first. <Link to="/app/profile">Send the link again</Link></Note>}
        <form className="form-stack" noValidate onSubmit={form.submit(async (v) => {
          const body = { ...v, organizationId: v.organizationId || undefined };
          // The same details sent again (after an error) reuse the key, so no second project is made.
          let data;
          try {
            ({ data } = await api.post('/projects', { ...body, idempotencyKey: createKey.keyFor(body) }));
          } catch (error) {
            // This form's key already made a project that was deleted or changed since. The key is
            // dropped, so the next press makes a new project, which takes a second, deliberate press.
            if (error.code === 'IDEMPOTENCY_KEY_REUSED') {
              createKey.done();
              client.invalidateQueries();
              error.message = 'An earlier try of this form already made a project, which was deleted or changed since. Check your projects, then press Create project again to make a new one.';
            }
            throw error;
          }
          createKey.done(); client.invalidateQueries(); setCreated(data);
        })}>
          <FormError form={form} />
          <Field form={form} name="name" label="Project name" placeholder="My e-commerce platform" autoFocus />
          <Field form={form} name="description" label="Description (optional)" as="textarea" rows={2} />
          {orgs.length > 1 && <Field form={form} name="organizationId" label="Organization" as="select">{orgs.map((o) => <option key={o.id} value={o.role === 'owner' ? '' : o.id}>{o.name}</option>)}</Field>}
          <Field form={form} name="environment" label="Environment" as="select" hint="Use a separate project for each environment, so test data never mixes with real data."><option value="development">Development</option><option value="staging">Staging</option><option value="production">Production</option></Field>
          <Field form={form} name="integrationType" label="How your application receives restores" as="select" hint="You can change this later."><option value="sdk">SDK worker: your app asks UNDO (no public URL needed)</option><option value="webhook">Webhook: UNDO calls your app</option></Field>
          <div className="form-actions"><Button type="submit" disabled={form.busy || !user.emailVerified}>{form.busy ? 'Creating…' : 'Create project'}</Button><Link className="btn btn-outline" to="/app/projects">Cancel</Link></div>
        </form>
      </div>
      {created && !created.credential && (
        <Note tone="warn" className="mt-4">
          The project {created.project.name} was created. {created.firstKey === 'UNAVAILABLE'
            ? 'Its first API key was revoked or no longer exists, so no secret can be shown.'
            : 'Its first API key was shown, or may have been shown, in an earlier answer, and a secret is never shown twice.'}{' '}
          If you do not have it, <Link to={`/app/projects/${created.project.id}`}>open the project</Link> and make a new key on its API keys page.
        </Note>
      )}
      {created?.credential && (
        <SecretsDialog show title={`Keys for ${created.project.name}`} secrets={credentialSecrets(created.credential)} onClose={() => navigate(`/app/projects/${created.project.id}`)}>
          <p className="mb-0">This key can record changes, apply restores, read history, request restores and report incidents. It cannot approve restores. You can create keys with fewer or other permissions on the API keys page.</p>
        </SecretsDialog>
      )}
    </>
  );
}
