import { Link } from 'react-router-dom';
import Add from '@mui/icons-material/Add';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useGet } from '../../hooks/useApi.js';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { Empty, Note, QueryView } from '../../components/Feedback.jsx';
import { BarList, DailyChart } from '../../components/Charts.jsx';
import { Operation, RecordName, Time } from '../../components/Lists.jsx';
import { ChangeSummary } from '../../components/Values.jsx';
import { DemoChip, Status } from '../../components/Status.jsx';
import { formatBytes, formatNumber, OPERATION_LABEL, plural, sentence } from '../../utils/format.js';

const Figure = ({ label, value, note, to }) => {
  const body = <dl className="m-0"><dt>{label}</dt><dd className="num">{value}{note && <small>{note}</small>}</dd></dl>;
  return to ? <Link to={to}>{body}</Link> : <div>{body}</div>;
};

export default function Dashboard() {
  const { user } = useAuth();
  const query = useGet('/dashboard', {}, { refetchInterval: 20_000 });
  const stats = useGet('/usage/analytics', {});
  return (
    <>
      <PageHead title="Overview" actions={<Link className="btn btn-primary" to="/app/projects/new"><Add />New project</Link>} />
      {!user.emailVerified && <Note tone="warn" className="mb-3">Confirm your email address to create projects. <Link to="/app/profile">Send the link again</Link></Note>}
      <QueryView query={query} rows={8}>{({ totals: t, recentEvents, recentIncidents, pendingRequests, projects }) => {
        if (!projects.length) {
          return <div className="panel"><Empty title="Connect your first application" actions={<><Link className="btn btn-primary" to="/app/projects/new">Create a project</Link><Link className="btn btn-outline" to="/docs/getting-started">Read the guide</Link></>}>A project holds the keys and the history of one application. After your app sends its first change, activity appears here.</Empty></div>;
        }
        return (
          <div className="sections">
            {t.unconfirmedEvents > 0 && <Note tone="warn">{plural(t.unconfirmedEvents, 'change')} older than 10 minutes {t.unconfirmedEvents === 1 ? 'is' : 'are'} not confirmed by your application. <Link to="/app/activity?status=PENDING">Review</Link></Note>}
            <div className="figures">
              <Figure label="Changes captured" value={formatNumber(t.events)} note={`${formatNumber(t.eventsThisMonth)} this month`} to="/app/activity" />
              <Figure label="Recoverable changes" value={formatNumber(t.recoverableChanges)} note={`${plural(t.recordsTracked, 'record')} tracked`} to="/app/activity?status=COMMITTED" />
              <Figure label="Restores to approve" value={formatNumber(t.pendingRecoveries)} note="Nothing is written before approval" to="/app/recovery?status=PENDING_APPROVAL" />
              <Figure label="Active incidents" value={formatNumber(t.activeIncidents)} note="Open, acknowledged or investigating" to="/app/incidents" />
              <Figure label="Projects" value={formatNumber(t.projects)} note={`${t.connectedProjects} connected now`} to="/app/projects" />
              <Figure label="API requests" value={formatNumber(t.apiRequestsThisMonth)} note="This month" to="/app/usage" />
              <Figure label="History stored" value={formatBytes(t.storageBytes)} note="After compression" to="/app/usage" />
              <Figure label="Restored" value={formatNumber(stats.data?.totals.recoveriesSucceeded)} note="Last 30 days" to="/app/recovery?status=SUCCEEDED" />
            </div>

            <div className="split">
              <Panel title="Recent activity" actions={<Link to="/app/activity">View all</Link>}>
                {recentEvents.length ? (
                  <ul className="list">{recentEvents.map((e) => (
                    <li key={e.id} className="list-row" style={{ alignItems: 'flex-start' }}>
                      <div><div className="row-flex"><Operation value={e.operation} /><Link to={`/app/events/${e.id}`} style={{ color: 'var(--ink)', fontWeight: 550 }}>{e.resourceLabel || e.resourceId}</Link>{e.status !== 'COMMITTED' && <Status type="event" value={e.status} />}</div><ChangeSummary event={e} max={2} /></div>
                      <div className="text-end text-muted" style={{ fontSize: '0.875rem' }}><Time value={e.occurredAt} /><br />{e.actor?.name || e.actor?.id || ''}</div>
                    </li>
                  ))}</ul>
                ) : <Empty title="No changes yet" actions={<Link className="btn btn-primary" to={`/app/projects/${projects[0].id}`}>Finish the setup</Link>}>Send the first change from your application.</Empty>}
              </Panel>
              <div className="sections">
                <Panel title="Waiting for approval" actions={<Link to="/app/recovery">Recovery</Link>}>
                  {pendingRequests.length ? <ul className="list">{pendingRequests.map((r) => <li key={r.id} className="list-row"><div><RecordName item={r} to={`/app/recovery/${r.id}`} /></div><span className="text-muted nowrap">{plural(r.fields.length, 'field')}</span></li>)}</ul> : <div className="panel-body text-muted">No restores are waiting.</div>}
                </Panel>
                <Panel title="Active incidents" actions={<Link to="/app/incidents">Incidents</Link>}>
                  {recentIncidents.length ? <ul className="list">{recentIncidents.map((i) => <li key={i.id}><div className="list-row"><Link to={`/app/incidents/${i.id}`} style={{ color: 'var(--ink)', fontWeight: 550 }}>{i.title}</Link><Status type="severity" value={i.severity} /></div><span className="sub">{plural(i.affectedCount, 'record')} in {i.projectName}, <Time value={i.createdAt} /></span></li>)}</ul> : <div className="panel-body text-muted">No unusual activity was found.</div>}
                </Panel>
                <Panel title="Projects" actions={<Link to="/app/projects">All projects</Link>}>
                  <ul className="list">{projects.slice(0, 5).map((p) => <li key={p.id} className="list-row"><div><Link to={`/app/projects/${p.id}`} style={{ color: 'var(--ink)', fontWeight: 550 }}>{p.name}</Link><span className="sub">{sentence(p.environment)}, {plural(p.events, 'event')}</span></div><Status type="connection" value={p.connectionStatus} /></li>)}</ul>
                </Panel>
              </div>
            </div>

            {stats.data && (
              <>
                <DailyChart title="Changes per day" text="Last 30 days, all projects" data={stats.data.daily} series={[{ key: 'events', name: 'Changes', color: '#33405c' }]} />
                <div className="halves">
                  <Panel title="Changes by type"><div className="panel-body"><BarList rows={stats.data.operations.map((o) => ({ key: o.operation, label: OPERATION_LABEL[o.operation], value: o.count }))} /></div></Panel>
                  <Panel title="Changes by project"><div className="panel-body"><BarList rows={stats.data.projects.map((p) => ({ key: p.projectId, label: p.name, value: p.count }))} /></div></Panel>
                </div>
              </>
            )}
            {user.isDemo && <p className="text-muted"><DemoChip /> This account was filled by the seed script.</p>}
          </div>
        );
      }}</QueryView>
    </>
  );
}
