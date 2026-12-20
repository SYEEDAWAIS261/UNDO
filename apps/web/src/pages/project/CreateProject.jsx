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
  return (
    <>
      <PageHead title="New project" crumbs={[['Projects', '/app/projects']]} />
      <div style={{ maxWidth: 620 }}>
        {!user.emailVerified && <Note tone="warn" className="mb-4">Confirm your email address first. <Link to="/app/profile">Send the link again</Link></Note>}
        <form className="form-stack" noValidate onSubmit={form.submit(async (v) => { const { data } = await api.post('/projects', { ...v, organizationId: v.organizationId || undefined }); client.invalidateQueries(); setCreated(data); })}>
          <FormError form={form} />
          <Field form={form} name="name" label="Project name" placeholder="My e-commerce platform" autoFocus />
          <Field form={form} name="description" label="Description (optional)" as="textarea" rows={2} />
          {orgs.length > 1 && <Field form={form} name="organizationId" label="Organization" as="select">{orgs.map((o) => <option key={o.id} value={o.role === 'owner' ? '' : o.id}>{o.name}</option>)}</Field>}
          <Field form={form} name="environment" label="Environment" as="select" hint="Use a separate project for each environment, so test data never mixes with real data."><option value="development">Development</option><option value="staging">Staging</option><option value="production">Production</option></Field>
          <Field form={form} name="integrationType" label="How your application receives restores" as="select" hint="You can change this later."><option value="sdk">SDK worker: your app asks UNDO (no public URL needed)</option><option value="webhook">Webhook: UNDO calls your app</option></Field>
          <div className="form-actions"><Button type="submit" disabled={form.busy || !user.emailVerified}>{form.busy ? 'Creating…' : 'Create project'}</Button><Link className="btn btn-outline" to="/app/projects">Cancel</Link></div>
        </form>
      </div>
      {created && (
        <SecretsDialog show title={`Keys for ${created.project.name}`} secrets={credentialSecrets(created.credential)} onClose={() => navigate(`/app/projects/${created.project.id}`)}>
          <p className="mb-0">This key can record changes, apply restores, read history, request restores and report incidents. It cannot approve restores. You can create keys with fewer or other permissions on the API keys page.</p>
        </SecretsDialog>
      )}
    </>
  );
}
