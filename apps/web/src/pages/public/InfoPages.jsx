import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useGet } from '../../hooks/useApi.js';
import { useTitle } from '../../components/Layout.jsx';
import { CodeBlock, Note, QueryView } from '../../components/Feedback.jsx';
import { Field, FormError, rules, useZodForm } from '../../components/Forms.jsx';
import { PlanGrid } from '../../components/Plans.jsx';

function Page({ title, intro, children }) {
  useTitle(title);
  return <div className="simple-page"><div className="wrap"><h1>{title}</h1><p className="intro">{intro}</p>{children}</div></div>;
}
const Rows = ({ rows }) => rows.map(([title, text, points]) => <section className="feature-row" key={title}><h2>{title}</h2><div><p>{text}</p>{points && <ul>{points.map((p) => <li key={p}>{p}</li>)}</ul>}</div></section>);

export const Features = () => (
  <Page title="Features" intro="What UNDO records, what it can bring back, and how it keeps control with you.">
    <Rows rows={[
      ['Change tracking', 'Every reported create, update and delete is stored with the values before and after, the person or system behind it, and the time.', ['Nested fields such as specs.ram are tracked separately', 'Bulk changes stay grouped', 'Each change is confirmed as committed, failed or cancelled', 'Changes made outside your integration are flagged when they are noticed']],
      ['Version history', 'Open any record to see all its versions and compare any two of them.', ['Search by record, person or field', 'Filter by project, change, status and date', 'Export an activity report as CSV on paid plans']],
      ['Granular recovery', 'Restore one field, several fields, a whole record or a deleted record.', ['A preview shows the current value next to the old one', 'Fields you do not select are never written', 'A restore is a new history entry and can itself be undone']],
      ['Conflict protection', 'UNDO checks for newer changes three times: when you ask, when someone approves, and in your own database at the moment of writing.', ['A changed value stops the restore', 'You always see what was found instead']],
      ['Detection rules', 'Fixed thresholds that you set for each project. They are simple counting rules, not AI, so you can always tell why one was triggered.', ['Number or percentage of records within a time window', 'Optionally for one resource, one field or one person', 'An incident lists what was affected and offers to restore it together']],
      ['Teams and roles', 'Owners, members and viewers for each project, and administrators for the whole organization.', ['Choose who may approve restores', 'Require a second person on the Business plan']],
      ['Privacy controls', 'Passwords, tokens, API keys and card data are removed before anything is stored. Add your own fields to the list.', ['The SDK removes them before they leave your server', 'Choose how many days history is kept']],
    ]} />
    <Link className="btn btn-primary btn-lg mt-4" to="/register">Start Building Free</Link>
  </Page>
);

export const HowItWorks = () => (
  <Page title="How it works" intro="UNDO never connects to your database. Your application reports changes, and your application applies restores.">
    <Rows rows={[
      ['1. Connect', 'Create a project and add the SDK to your backend with the project\'s keys. Each request is signed, so nobody else can write to your history.'],
      ['2. Record', 'Wrap your writes with the tracker. On a MongoDB replica set the write and its history entry are saved in one transaction, then delivered to UNDO.'],
      ['3. Confirm', 'UNDO accepting a change is not proof that your database saved it. A change therefore starts as pending and counts only after your application confirms it. The tracker does this for you.'],
      ['4. Notice', 'Look through the activity yourself, or let detection rules open an incident when something unusual happens.'],
      ['5. Preview', 'Choose a change and the fields you want back. You see the current value, the old value, and whether something newer would be replaced.'],
      ['6. Approve', 'A person approves the restore. Until then nothing has been sent to your application.'],
      ['7. Restore', 'Your backend receives a signed instruction containing the new value and the value it should find. It writes only if they match.'],
      ['8. Verify', 'Your application reports the stored values. UNDO compares them with what was asked, and adds the restore to the history.'],
    ]} />
    <section className="feature-row"><h2>What it cannot do</h2><div><ul className="mt-0"><li>Restore something your application never reported.</li><li>Bring back fields you excluded, or files that were deleted from storage.</li><li>Take back effects in the outside world, such as sent emails or completed payments.</li><li>Replace database backups.</li></ul></div></section>
  </Page>
);

export const Developers = () => (
  <Page title="Developer integration" intro="A Node.js SDK for capture and restore, and a signed REST API for everything else.">
    <div className="two" style={{ gap: 40 }}>
      <div className="prose"><h2 className="mt-0">SDK</h2><p>The SDK validates your data, removes private fields, signs and retries requests, and runs your restore handlers.</p><ul><li>Choose whether a write stops or continues when UNDO cannot be reached</li><li>Transactional outbox for MongoDB</li><li>Tested adapter for Mongoose models</li><li>Restores by worker or by webhook</li></ul><h2>REST API</h2><p>Use it from any language. The OpenAPI document describes every endpoint, and the security guide explains the signature.</p><p className="row-flex"><Link className="btn btn-primary" to="/docs/getting-started">Getting started</Link><a className="btn btn-outline" href="/api/docs/">API reference</a><a className="btn btn-outline" href="/api/openapi.json">OpenAPI file</a></p></div>
      <CodeBlock code={`const { Undo } = require('@undo/sdk');

const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  baseUrl: process.env.UNDO_API_URL,
});

// Any database: record, write, confirm.
await undo.track({
  resource: 'product',
  resourceId: product.id,
  operation: 'UPDATE',
  before: product,
  after: { ...product, price: 58000 },
  actor: { id: user.id, name: user.name },
}, () => db.updatePrice(product.id, 58000));

// Read the history of one record.
const { events } = await undo.getHistory({
  resource: 'product',
  resourceId: product.id,
});

// Ask for the old price back. A person approves it.
await undo.restore({
  eventId: events[0].id,
  fields: ['price'],
  reason: 'Typed wrong',
});`} />
    </div>
  </Page>
);

export function Pricing() {
  const query = useGet('/plans');
  return (
    <Page title="Pricing" intro="Start free and change the plan when you need more. Prices are per organization.">
      <QueryView query={query}>{(plans) => <PlanGrid plans={plans} action={(p) => <Link className={`btn ${p.key === 'free' ? 'btn-primary' : 'btn-outline'}`} to={p.key === 'free' ? '/register' : '/contact'}>{p.key === 'free' ? 'Start free' : 'Contact us'}</Link>} />}</QueryView>
      <div className="prose mt-5"><h2>What counts as an event?</h2><p>Each recorded create, update or delete of one record. A bulk change of 50 products counts as 50. Reading history and restoring are free.</p><h2>What happens at the limit?</h2><p>You are notified at 80% and at 100%. After that, new changes are refused until the next month. Changes in the transactional outbox are not lost. They wait in your database and are sent when there is room again.</p><h2>How do I pay?</h2><p>Online payments are not active yet. <Link to="/contact">Contact us</Link> about a paid plan.</p></div>
    </Page>
  );
}

const TOPICS = [['sales', 'Plans and pricing'], ['support', 'Help with my project'], ['security', 'Report a security problem'], ['other', 'Something else']];
export function Contact() {
  const [sent, setSent] = useState(false);
  const form = useZodForm(z.object({ name: rules.name, email: rules.email, topic: z.string(), message: z.string().trim().min(1, 'Write a message').max(5000, 'Use at most 5,000 characters') }), { name: '', email: '', topic: 'sales', message: '' });
  return (
    <Page title="Contact" intro="Ask about plans, integrations or a security problem.">
      <div style={{ maxWidth: 560 }}>
        {sent ? <Note tone="good">Your message was saved and the team can read it now.</Note> : (
          <form className="form-stack" noValidate onSubmit={form.submit(async (v) => { await api.post('/contact', v); setSent(true); })}>
            <FormError form={form} />
            <Field form={form} name="name" label="Name" autoComplete="name" /><Field form={form} name="email" type="email" label="Email address" autoComplete="email" />
            <Field form={form} name="topic" label="Topic" as="select">{TOPICS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</Field>
            <Field form={form} name="message" label="Message" as="textarea" rows={6} hint="Do not include passwords or secret keys." />
            <div><Button type="submit" disabled={form.busy}>{form.busy ? 'Sending…' : 'Send message'}</Button></div>
          </form>
        )}
      </div>
    </Page>
  );
}
