import { Link } from 'react-router-dom';
import Dashboard from '@mui/icons-material/SpaceDashboardOutlined';
import Folder from '@mui/icons-material/FolderOutlined';
import Timeline from '@mui/icons-material/TimelineOutlined';
import Restore from '@mui/icons-material/RestoreOutlined';
import Warning from '@mui/icons-material/WarningAmberOutlined';
import BarChart from '@mui/icons-material/BarChartOutlined';
import Speed from '@mui/icons-material/SpeedOutlined';
import Group from '@mui/icons-material/GroupOutlined';
import CreditCard from '@mui/icons-material/CreditCardOutlined';
import MenuBook from '@mui/icons-material/MenuBookOutlined';
import { useGet } from '../hooks/useApi.js';
import { Shell } from './Shell.jsx';

export default function AppLayout() {
  const { data } = useGet('/dashboard', {}, { refetchInterval: 20_000 });
  const t = data?.totals;
  return (
    <Shell
      home="/app" search
      groups={[
        { links: [
          { to: '/app', text: 'Overview', icon: Dashboard, end: true },
          { to: '/app/activity', text: 'Activity', icon: Timeline },
          { to: '/app/recovery', text: 'Recovery', icon: Restore, count: t?.pendingRecoveries },
          { to: '/app/incidents', text: 'Incidents', icon: Warning, count: t?.activeIncidents },
          { to: '/app/projects', text: 'Projects', icon: Folder },
        ] },
        { label: 'Insights', links: [{ to: '/app/analytics', text: 'Analytics', icon: BarChart }, { to: '/app/usage', text: 'API usage', icon: Speed }] },
        { label: 'Organization', links: [{ to: '/app/team', text: 'Team', icon: Group }, { to: '/app/billing', text: 'Billing', icon: CreditCard }] },
      ]}
      footer={<Link to="/docs/getting-started" className="side-link"><MenuBook aria-hidden="true" />Documentation</Link>}
    />
  );
}
