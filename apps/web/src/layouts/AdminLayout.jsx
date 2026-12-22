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
import { useAuth } from '../contexts/AuthContext.jsx';
import { Note } from '../components/Feedback.jsx';

/** Shown on every administration page until the administrator uses two-factor authentication. */
function TwoFactorWarning() {
  const { user } = useAuth();
  if (user?.twoFactorEnabled) return null;
  return (
    <Note tone="warn" className="mb-3">
      <strong>Your administrator account does not use two-factor authentication.</strong> An administrator can suspend users and reset their sign-in protection, so a stolen password would put every account at risk. <Link to="/app/security">Turn on two-factor authentication</Link>
    </Note>
  );
}

export default function AdminLayout() {
  return (
    <Shell
      home="/admin" className="admin-shell" notice={<TwoFactorWarning />}
      groups={[{ label: 'Platform administration', links: [
        { to: '/admin', text: 'Overview', icon: Dashboard, end: true }, { to: '/admin/users', text: 'Users', icon: People }, { to: '/admin/projects', text: 'Projects', icon: Folder },
        { to: '/admin/jobs', text: 'Background jobs', icon: Work }, { to: '/admin/plans', text: 'Plans', icon: Sell }, { to: '/admin/audit', text: 'Security log', icon: Security },
        { to: '/admin/messages', text: 'Messages', icon: Mail }, { to: '/admin/settings', text: 'Settings', icon: Settings },
      ] }]}
      footer={<Link to="/app" className="side-link"><ArrowBack aria-hidden="true" />Customer dashboard</Link>}
    />
  );
}
