import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { Dropdown, Offcanvas } from 'react-bootstrap';
import Tooltip from '@mui/material/Tooltip';
import Menu from '@mui/icons-material/Menu';
import Search from '@mui/icons-material/Search';
import Notifications from '@mui/icons-material/NotificationsNoneOutlined';
import { Logo } from '../components/Brand.jsx';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useGet } from '../hooks/useApi.js';
import { setTimeZone } from '../utils/format.js';

function Sidebar({ groups, footer, home }) {
  return (
    <div className="sidebar"><div className="side-inner">
      <Link to={home} className="side-brand" aria-label="UNDO, go to overview"><Logo light={home === '/admin'} /></Link>
      <nav aria-label="Main">
        {groups.map(({ label, links }) => (
          <div className="side-group" key={label || 'main'}>
            {label && <span>{label}</span>}
            {links.map(({ to, text, icon: Icon, count, end }) => (
              <NavLink key={to} to={to} end={end} className="side-link"><Icon aria-hidden="true" />{text}{count > 0 && <span className="count">{count > 99 ? '99+' : count}</span>}</NavLink>
            ))}
          </div>
        ))}
      </nav>
      {footer && <div className="side-foot">{footer}</div>}
    </div></div>
  );
}

/** Frame shared by the customer dashboard and the admin console. */
export function Shell({ groups, footer, home, search = false, className = '', notice = null }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [menuFor, setMenuFor] = useState(null);
  const [query, setQuery] = useState('');
  const { meta } = useGet('/notifications', { limit: 1 }, { refetchInterval: 30_000 });
  const unread = meta?.unreadCount || 0;
  const open = menuFor === location.pathname;
  setTimeZone(user.preferences.timezone);

  useEffect(() => { window.scrollTo(0, 0); }, [location.pathname]);

  const submit = (e) => {
    e.preventDefault();
    if (query.trim()) navigate(`/app/activity?q=${encodeURIComponent(query.trim())}`);
  };
  const initials = user.name.split(/\s+/).slice(0, 2).map((p) => p[0]).join('').toUpperCase();

  return (
    <div className={`shell ${className}`}>
      <a href="#content" className="skip-link">Skip to content</a>
      <Sidebar groups={groups} footer={footer} home={home} />
      <Offcanvas show={open} onHide={() => setMenuFor(null)} className={className} style={{ width: 264 }} aria-label="Menu"><Sidebar groups={groups} footer={footer} home={home} /></Offcanvas>
      <div style={{ minWidth: 0 }}>
        <header className="topbar">
          <button type="button" className="icon-btn menu-btn" aria-label="Open menu" onClick={() => setMenuFor(location.pathname)}><Menu /></button>
          {search && <form role="search" onSubmit={submit}><Search aria-hidden="true" /><input className="form-control" type="search" aria-label="Search activity" placeholder="Search records, people or fields" value={query} onChange={(e) => setQuery(e.target.value)} /></form>}
          <div className="spacer" />
          <Tooltip title="Notifications"><Link to="/app/notifications" className="icon-btn" aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}><Notifications />{unread > 0 && <i className="dot" />}</Link></Tooltip>
          <Dropdown align="end">
            <Dropdown.Toggle as="button" type="button" className="user-toggle" aria-label="Your account"><span className="avatar" aria-hidden="true">{initials}</span></Dropdown.Toggle>
            <Dropdown.Menu>
              <Dropdown.Header><strong style={{ color: 'var(--ink)' }}>{user.name}</strong><br />{user.email}</Dropdown.Header>
              <Dropdown.Item as={Link} to="/app/profile">Profile</Dropdown.Item>
              <Dropdown.Item as={Link} to="/app/security">Account security</Dropdown.Item>
              <Dropdown.Item as={Link} to="/app/billing">Billing</Dropdown.Item>
              {user.platformRole === 'admin' && <Dropdown.Item as={Link} to={home === '/admin' ? '/app' : '/admin'}>{home === '/admin' ? 'Customer dashboard' : 'Platform administration'}</Dropdown.Item>}
              <Dropdown.Divider />
              <Dropdown.Item as="button" onClick={async () => { await logout(); navigate('/login'); }}>Sign out</Dropdown.Item>
            </Dropdown.Menu>
          </Dropdown>
        </header>
        <main id="content" className="page" tabIndex={-1} style={{ outline: 'none' }}>{notice}<Outlet /></main>
      </div>
    </div>
  );
}
