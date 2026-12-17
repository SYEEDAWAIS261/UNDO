import { Link, NavLink, Outlet, useOutletContext, useParams } from 'react-router-dom';
import { useGet } from '../../hooks/useApi.js';
import { PageHead } from '../../components/Layout.jsx';
import { Note, QueryView } from '../../components/Feedback.jsx';
import { DemoChip, Status } from '../../components/Status.jsx';
import { sentence } from '../../utils/format.js';

/** The project and the viewer's role, for every tab. */
export const useProject = () => useOutletContext();

export default function ProjectLayout() {
  const { id } = useParams();
  const query = useGet(`/projects/${id}`, {}, { refetchInterval: 15_000 });
  return (
    <QueryView query={query} rows={8}>{(project) => {
      const isOwner = project.role === 'owner';
      const base = `/app/projects/${id}`;
      const tabs = [['', 'Overview'], ...(isOwner ? [['/credentials', 'API keys']] : []), ['/integrations', 'Integrations'], ['/rules', 'Detection rules'], ['/team', 'Team'], ...(isOwner ? [['/settings', 'Settings']] : [])];
      return (
        <>
          <PageHead title={project.name} crumbs={[['Projects', '/app/projects']]} actions={<><Link className="btn btn-outline" to={`/app/activity?projectId=${id}`}>Activity</Link><Link className="btn btn-outline" to={`/app/recovery?projectId=${id}`}>Restores</Link></>}>
            <span className="row-flex"><Status type="connection" value={project.connectionStatus} /><span className="chip">{sentence(project.environment)}</span><DemoChip show={project.isDemo} /></span>
          </PageHead>
          {project.status === 'suspended' && <Note tone="bad" className="mb-3">This project is suspended. Its API keys do not work. Contact support.</Note>}
          <nav className="tabs" aria-label="Project">{tabs.map(([path, text]) => <NavLink key={path} to={base + path} end={!path}>{text}</NavLink>)}</nav>
          <Outlet context={{ project, isOwner }} />
        </>
      );
    }}</QueryView>
  );
}
