import { Link } from 'react-router-dom';
import CheckCircle from '@mui/icons-material/CheckCircle';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import { useGet } from '../../hooks/useApi.js';
import { Panel } from '../../components/Layout.jsx';
import { CodeBlock, CopyField } from '../../components/Feedback.jsx';
import { DailyChart } from '../../components/Charts.jsx';
import { Time } from '../../components/Lists.jsx';
import { approvalLabel, formatBytes, formatDate, formatNumber, plural, sentence } from '../../utils/format.js';
import { useProject } from './ProjectLayout.jsx';

const FIRST_EVENT = `const { Undo } = require('@undo/sdk');

const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  baseUrl: '${window.location.origin}/api/v1',
});

// Records the change, runs your write, then confirms it.
await undo.track({
  resource: 'product', resourceId: '42', operation: 'UPDATE',
  before: { price: 85000 }, after: { price: 58000 },
}, () => db.products.update('42', { price: 58000 }));`;

export default function ProjectOverview() {
  const { project, isOwner } = useProject();
  const { stats, connection } = project;
  const analytics = useGet('/usage/analytics', { projectId: project.id });
  const delivery = project.integrationType === 'webhook' ? stats.hasWebhook : Boolean(connection.lastRestorePollAt);
  const steps = [
    [Boolean(connection.firstSeenAt), 'Connect', 'Add the SDK and your keys to your backend.', '/docs/nodejs-integration'],
    [stats.events > 0, 'Send a change', 'Record a create, update or delete.', '/docs/capture-update'],
    [stats.integrations > 0, 'Register a restore handler', 'Tell UNDO which resources your app can restore.', '/docs/restore-handlers'],
    [delivery, project.integrationType === 'webhook' ? 'Add the webhook URL' : 'Start the restore worker', project.integrationType === 'webhook' ? 'UNDO sends approved restores to this address.' : 'Your app then picks up approved restores.', project.integrationType === 'webhook' ? `/app/projects/${project.id}/integrations` : '/docs/restore-handlers'],
  ];
  const ready = steps.every(([done]) => done);
  return (
    <div className="sections">
      {!ready && (
        <Panel title="Set up this project" text={`${steps.filter(([d]) => d).length} of ${steps.length} steps done`}>
          <div className="split" style={{ padding: 18 }}>
            <ol className="list">{steps.map(([done, title, text, to]) => <li key={title} style={{ paddingInline: 0 }}><div className="d-flex" style={{ gap: 12 }}>{done ? <CheckCircle style={{ color: 'var(--green)' }} titleAccess="Done" /> : <RadioButtonUnchecked style={{ color: 'var(--muted)' }} titleAccess="Not done" />}<div><strong style={{ fontWeight: 600 }}>{title}</strong><span className="sub">{text} {!done && <Link to={to}>Show me how</Link>}</span></div></div></li>)}</ol>
            <div>{isOwner && <p className="mb-2">Lost your secret key? <Link to={`/app/projects/${project.id}/credentials`}>Create a new one</Link>.</p>}<CodeBlock code={FIRST_EVENT} /></div>
          </div>
        </Panel>
      )}
      <div className="figures">
        {[['Changes captured', formatNumber(stats.events), `${plural(stats.records, 'record')} tracked`], ['Restored', formatNumber(stats.recoveries), 'Completed and verified'], ['Active incidents', formatNumber(stats.activeIncidents), null], ['History stored', formatBytes(stats.storageBytes), 'After compression']].map(([label, value, note]) => <div key={label}><dl className="m-0"><dt>{label}</dt><dd className="num">{value}{note && <small>{note}</small>}</dd></dl></div>)}
      </div>
      <div className="split">
        {analytics.data ? <DailyChart title="Changes per day" text="Last 30 days" data={analytics.data.daily} series={[{ key: 'events', name: 'Changes', color: '#33405c' }]} /> : <Panel title="Changes per day"><div className="panel-body chart" /></Panel>}
        <Panel title="Details"><div className="panel-body">
          <div className="mb-3"><div className="form-label">Project ID</div><CopyField value={project.id} label="Copy project ID" /></div>
          <dl className="facts">
            {project.description && <><dt>Description</dt><dd>{project.description}</dd></>}
            <dt>Organization</dt><dd>{project.organization?.name}</dd>
            <dt>Restore delivery</dt><dd>{project.integrationType === 'webhook' ? 'Webhook' : 'SDK worker'}</dd>
            <dt>History kept</dt><dd>{plural(project.settings.retentionDays, 'day')}</dd>
            <dt>Approved by</dt><dd>{approvalLabel(project.settings.approval)}</dd>
            <dt>Last request</dt><dd><Time value={connection.lastSeenAt} /></dd>
            <dt>Last change</dt><dd><Time value={connection.lastEventAt} /></dd>
            <dt>Created</dt><dd>{formatDate(project.createdAt)}</dd>
            <dt>Your role</dt><dd>{sentence(project.role)}</dd>
          </dl>
        </div></Panel>
      </div>
    </div>
  );
}
