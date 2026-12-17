import { Link } from 'react-router-dom';
import { useGet } from '../../hooks/useApi.js';
import { PageHead } from '../../components/Layout.jsx';
import { Empty, QueryView } from '../../components/Feedback.jsx';
import { DataTable, FilterSelect, Pager, ProjectFilter, Time, useFilters } from '../../components/Lists.jsx';
import { DemoChip, Status } from '../../components/Status.jsx';
import { formatNumber } from '../../utils/format.js';

const ACTIVE = 'open,acknowledged,investigating';

export default function Incidents() {
  const [f, set] = useFilters({ status: ACTIVE });
  const query = useGet('/incidents', { projectId: f.projectId, status: f.status === 'all' ? '' : f.status, severity: f.severity, page: f.page }, { keep: true, refetchInterval: 10_000 });
  return (
    <>
      <PageHead title="Incidents">Unusually large activity, found by the rules you set for each project. It can be perfectly legitimate, so nothing is changed automatically.</PageHead>
      <div className="filters">
        <ProjectFilter value={f.projectId} onChange={(projectId) => set({ projectId })} />
        <FilterSelect label="Status" value={f.status} onChange={(status) => set({ status })} options={[[ACTIVE, 'Active'], ['resolved', 'Resolved'], ['dismissed', 'Dismissed'], ['all', 'All']]} />
        <FilterSelect label="Severity" value={f.severity} onChange={(severity) => set({ severity })} options={[['', 'Any severity'], ['critical', 'Critical'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']]} />
      </div>
      <div className="panel">
        <QueryView query={query} empty={<Empty title="No incidents here" actions={<Link className="btn btn-outline" to="/app/projects">Review detection rules</Link>}>When activity passes a threshold in one of your rules, it is listed here with everything it affected.</Empty>}>
          {(rows, meta) => (
            <>
              <DataTable caption="Incidents" rows={rows} columns={[
                { label: 'Incident', render: (i) => <><Link to={`/app/incidents/${i.id}`}>{i.title}</Link><span className="sub">{i.description}</span>{i.isDemo && <DemoChip />}</> },
                { label: 'Severity', render: (i) => <Status type="severity" value={i.severity} /> },
                { label: 'Records', right: true, render: (i) => formatNumber(i.affectedCount) },
                { label: 'Project', render: (i) => i.projectName },
                { label: 'When', render: (i) => <Time value={i.createdAt} /> },
                { label: 'Status', render: (i) => <Status type="incident" value={i.status} /> },
              ]} />
              <Pager meta={meta} onPage={(page) => set({ page })} />
            </>
          )}
        </QueryView>
      </div>
    </>
  );
}
