import { Link } from 'react-router-dom';
import Dashboard from '@mui/icons-material/SpaceDashboardOutlined';
import People from '@mui/icons-material/PeopleOutlined';
import Folder from '@mui/icons-material/FolderOutlined';
import Work from '@mui/icons-material/WorkHistoryOutlined';
import Sell from '@mui/icons-material/SellOutlined';
import Security from '@mui/icons-material/GppGoodOutlined';
import Mail from '@mui/icons-material/MailOutlined';
import Settings from '@mui/icons-material/SettingsOutlined';
import ArrowBack from '@mui/icons-material/ArrowBack';
import { Shell } from './Shell.jsx';

export default function AdminLayout() {
  return (
    <Shell
      home="/admin" className="admin-shell"
      groups={[{ label: 'Platform administration', links: [
        { to: '/admin', text: 'Overview', icon: Dashboard, end: true }, { to: '/admin/users', text: 'Users', icon: People }, { to: '/admin/projects', text: 'Projects', icon: Folder },
        { to: '/admin/jobs', text: 'Background jobs', icon: Work }, { to: '/admin/plans', text: 'Plans', icon: Sell }, { to: '/admin/audit', text: 'Security log', icon: Security },
        { to: '/admin/messages', text: 'Messages', icon: Mail }, { to: '/admin/settings', text: 'Settings', icon: Settings },
      ] }]}
      footer={<Link to="/app" className="side-link"><ArrowBack aria-hidden="true" />Customer dashboard</Link>}
    />
  );
}
