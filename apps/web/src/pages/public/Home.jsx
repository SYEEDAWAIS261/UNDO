import { Link } from 'react-router-dom';
import { useGet } from '../../hooks/useApi.js';
import { useTitle } from '../../components/Layout.jsx';
import { CodeBlock, QueryView } from '../../components/Feedback.jsx';
import { PlanGrid } from '../../components/Plans.jsx';
import { HeroTrack } from './HeroTrack.jsx';
import { RecoveryDemo } from './RecoveryDemo.jsx';

const LOSSES = [
  ['A wrong price goes live', 'Orders come in before anyone notices, and nobody remembers the old number.'],
  ['A record is deleted', 'It is in last night\'s backup, together with everything else from last night.'],
  ['An import overwrites a column', 'Restoring the whole database would undo a day of correct work.'],
  ['A setting that worked is changed', 'Nobody knows who changed it, when, or what it was before.'],
];
const STEPS = [
  ['Your app reports a change', 'The SDK sends what changed, who changed it, and the values before and after.'],
  ['UNDO keeps the version', 'Each change becomes an entry that is never edited. Private fields are removed first.'],
  ['You choose what comes back', 'Compare old and current values, then pick one field, several, or the whole record.'],
  ['Your app writes it', 'After approval, your own backend applies the change and UNDO checks the result.'],
];
const FEATURES = [
  ['Restore one field', 'Bring back a price without touching the stock, the text or anything else that changed since.'],
  ['Bring back deleted records', 'Recreate a record with its original ID, when your integration supports it.'],
  ['Never overwrite newer work', 'If the live value is not what UNDO expects, the restore stops and shows you why.'],
  ['See unusual activity', 'Set thresholds such as "more than 100 products deleted in a minute" and get told at once.'],
  ['Approve before anything changes', 'Restores wait for a person. Teams can require a second one.'],
  ['Keep private data out', 'Passwords, tokens and card data are never stored. Exclude any other field yourself.'],
];
const CASES = [
  ['Online shops', 'Prices, stock, descriptions and specifications after a bad edit or import.'],
  ['SaaS products', 'Give your customers a history and an undo for the records they manage.'],
  ['Agencies', 'One project per client website, each with its own keys, team and history.'],
  ['Internal tools', 'Find out who changed an important record, and put it back.'],
];
const SECURITY = [
  ['We never connect to your database', 'Restores are requests to your backend. Your code decides what is written.'],
  ['Every request is signed', 'HMAC-SHA256 over the content, with a timestamp and a one-time value against replays.'],
  ['Projects are separated', 'The project comes from the key itself, so one customer\'s key cannot reach another\'s data.'],
  ['Secrets are shown once', 'Keys are encrypted with AES-256-GCM. You can rotate or revoke them at any time.'],
];
const FAQ = [
  ['Is UNDO a backup?', 'No. A backup returns a whole database to one moment. UNDO returns single values or records, and leaves everything else as it is now. Keep your backups: they protect against losing the database itself.'],
  ['Can it undo changes from before I connected it?', 'No. UNDO can only restore what your application reported. The first time it sees an existing record it also keeps that record\'s starting state.'],
  ['What if someone edited the record after the mistake?', 'You see both values. If the field you want to restore was changed again, you must confirm that the newer value may be replaced.'],
  ['What happens when UNDO is down?', 'With the transactional outbox, changes wait in your own database and are sent later. Your application keeps working.'],
  ['Which databases does it work with?', 'The Node.js SDK includes a tested adapter for MongoDB with Mongoose. For other databases you write a small restore handler. Other languages can use the signed REST API.'],
  ['Does it restore anything automatically?', 'No. Detection only informs you. A restore needs approval, unless a project owner deliberately allows API keys to approve.'],
];
const SNIPPET = `const products = createMongooseTracker({
  undo, model: Product, resource: 'product', outbox,
});

// Saves the product and its history in one transaction.
await products.update(id, { price: 58000 }, {
  actor: { id: admin.id, name: admin.name },
});

// Lets UNDO ask your app to put values back.
undo.registerHandler('product', createMongooseHandler({
  model: Product,
}));`;

export default function Home() {
  useTitle('');
  const plans = useGet('/plans');
  return (
    <>
      <section className="hero"><div className="wrap">
        <div className="hero-text">
          <h1>Every Change Has a Way Back.</h1>
          <div>
            <p>Track changes, protect important data, and recover what matters. UNDO brings reliable change history and recovery infrastructure to your applications through one developer-friendly integration.</p>
            <div className="form-actions"><Link className="btn btn-primary btn-lg" to="/register">Start Building Free</Link><Link className="btn btn-outline btn-lg" to="/docs">Explore Documentation</Link></div>
          </div>
        </div>
        <HeroTrack />
      </div></section>

      <section className="band" style={{ paddingTop: 56 }}><div className="wrap">
        <img className="shot" src="/screens/dashboard.png" width="1440" height="900" alt="The UNDO overview page with recent changes, restores waiting for approval and an active incident" />
        <p className="text-muted mt-3">The UNDO dashboard, filled with example data from the included demo store.</p>
      </div></section>

      <section className="band tint"><div className="wrap two">
        <div><h2>Small mistakes are hard to reverse</h2><p className="intro">The people who make them are usually doing their job. The software just has no memory.</p></div>
        <ul className="losses">{LOSSES.map(([a, b]) => <li key={a}><b>{a}</b><span>{b}</span></li>)}</ul>
      </div></section>

      <section className="band"><div className="wrap"><h2>How UNDO works</h2><ol className="steps">{STEPS.map(([a, b]) => <li key={a}><h3>{a}</h3><p>{b}</p></li>)}</ol></div></section>

      <section className="band" style={{ paddingTop: 0 }}><div className="wrap"><h2>Recovery that respects everything else</h2><div className="feature-list">{FEATURES.map(([a, b]) => <div key={a}><h3>{a}</h3><p>{b}</p></div>)}</div></div></section>

      <section className="band tint"><div className="wrap"><h2>Restore the price. Keep the rest.</h2><p className="intro">Choose a change on the left, tick the values you want back, and restore them. Values from the past are blue, here and everywhere in UNDO.</p><RecoveryDemo /></div></section>

      <section className="band"><div className="wrap two">
        <div><h2>Connect it in an afternoon</h2><p className="intro">Wrap the writes you care about and register a restore handler. The SDK signs requests, retries safely and keeps changes when the network fails.</p><div className="form-actions mt-4"><Link className="btn btn-primary" to="/docs/nodejs-integration">Node.js guide</Link><a className="btn btn-outline" href="/api/docs/">API reference</a></div></div>
        <CodeBlock code={SNIPPET} />
      </div></section>

      <section className="band tint"><div className="wrap"><h2>Where teams use it</h2><dl className="cases">{CASES.map(([a, b]) => <div key={a}><dt>{a}</dt><dd>{b}</dd></div>)}</dl></div></section>

      <section className="band dark"><div className="wrap two"><div><h2>Built so that a restore cannot do harm</h2><p className="intro">A tool that writes to your data has to be careful by design.</p><Link className="btn btn-outline mt-4" to="/docs/security">Read the security guide</Link></div><ul className="security-list">{SECURITY.map(([a, b]) => <li key={a}><b>{a}</b>{b}</li>)}</ul></div></section>

      <section className="band"><div className="wrap"><h2>Pricing</h2><p className="intro mb-4">Start free. Online payments are not active yet, so paid plans are arranged by contact.</p><QueryView query={plans} rows={4}>{(list) => <PlanGrid plans={list} action={(p) => <Link className={`btn ${p.key === 'free' ? 'btn-primary' : 'btn-outline'}`} to={p.key === 'free' ? '/register' : '/contact'}>{p.key === 'free' ? 'Start free' : 'Contact us'}</Link>} />}</QueryView></div></section>

      <section className="band tint"><div className="wrap two"><h2>Questions developers ask</h2><div className="faq">{FAQ.map(([q, a]) => <details key={q}><summary>{q}</summary><p>{a}</p></details>)}</div></div></section>

      <section className="band dark final"><div className="wrap"><div><h2>Give your application a memory</h2><p className="intro">The Free plan covers one project. The demo store shows the whole cycle in a few minutes.</p></div><div className="form-actions"><Link className="btn btn-light btn-lg" to="/register">Start Building Free</Link><Link className="btn btn-outline btn-lg" to="/docs/getting-started">Getting started</Link></div></div></section>
    </>
  );
}
