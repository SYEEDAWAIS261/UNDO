import { Link } from 'react-router-dom';
import Add from '@mui/icons-material/Add';
import { useGet } from '../../hooks/useApi.js';
import { PageHead } from '../../components/Layout.jsx';
import { Empty, QueryView } from '../../components/Feedback.jsx';
import { DataTable, Time } from '../../components/Lists.jsx';
import { DemoChip, Status } from '../../components/Status.jsx';
import { plural, sentence } from '../../utils/format.js';

export default function Projects() {
  const query = useGet('/projects');
  const create = <Link className="btn btn-primary" to="/app/projects/new"><Add />New project</Link>;
  return (
    <>
      <PageHead title="Projects" actions={create}>One project for each application and environment. Keys and history are never shared between projects.</PageHead>
      <div className="panel">
        <QueryView query={query} empty={<Empty title="No projects yet" actions={create}>Create one to get the keys for your application.</Empty>}>{(rows) => (
          <DataTable caption="Projects" rows={rows} columns={[
            { label: 'Project', render: (p) => <><Link to={`/app/projects/${p.id}`}>{p.name}</Link> <DemoChip show={p.isDemo} /><span className="sub">{p.description || p.id}</span></> },
            { label: 'Environment', render: (p) => sentence(p.environment) },
            { label: 'Connection', render: (p) => <Status type="connection" value={p.connectionStatus} /> },
            { label: 'Last change', render: (p) => <Time value={p.connection.lastEventAt} /> },
            { label: 'History kept', render: (p) => plural(p.settings.retentionDays, 'day') },
            { label: 'Your role', render: (p) => sentence(p.role) },
          ]} />
        )}</QueryView>
      </div>
    </>
  );
}
