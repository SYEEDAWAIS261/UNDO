import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { Offcanvas } from 'react-bootstrap';
import Menu from '@mui/icons-material/Menu';
import { Logo } from '../components/Brand.jsx';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useGet } from '../hooks/useApi.js';

const NAV = [['/features', 'Features'], ['/how-it-works', 'How it works'], ['/developers', 'Developers'], ['/docs', 'Documentation'], ['/pricing', 'Pricing']];
const Buttons = ({ user }) => (user
  ? <Link className="btn btn-primary" to="/app">Open dashboard</Link>
  : <><Link className="btn btn-outline" to="/login">Sign in</Link><Link className="btn btn-primary" to="/register">Start Building Free</Link></>);

export default function PublicLayout() {
  const { user } = useAuth();
  const { pathname, hash } = useLocation();
  const [menuFor, setMenuFor] = useState(null);
  const { data: site } = useGet('/site', {}, { staleTime: 60_000 });
  useEffect(() => { if (!hash) window.scrollTo(0, 0); }, [pathname, hash]);
  return (
    <>
      <a href="#content" className="skip-link">Skip to content</a>
      {site?.announcement && <div className="announce">{site.announcement}</div>}
      <header className="site-head"><div className="wrap">
        <Link to="/" aria-label="UNDO home"><Logo /></Link>
        <nav className="site-nav" aria-label="Main">{NAV.map(([to, text]) => <NavLink key={to} to={to}>{text}</NavLink>)}</nav>
        <div className="form-actions"><Buttons user={user} /></div>
        <button type="button" className="icon-btn menu-btn" aria-label="Open menu" onClick={() => setMenuFor(pathname)}><Menu /></button>
      </div></header>
      <Offcanvas placement="end" show={menuFor === pathname} onHide={() => setMenuFor(null)} style={{ width: 290 }} aria-label="Menu">
        <Offcanvas.Header closeButton><Logo /></Offcanvas.Header>
        <Offcanvas.Body><nav className="stack" style={{ gap: 4 }}>{NAV.map(([to, text]) => <NavLink key={to} to={to} className="side-link">{text}</NavLink>)}</nav><div className="stack mt-4" style={{ gap: 8 }}><Buttons user={user} /></div></Offcanvas.Body>
      </Offcanvas>
      <main id="content" tabIndex={-1} style={{ outline: 'none' }}><Outlet /></main>
      <footer className="site-foot"><div className="wrap">
        <div><Logo /><p>Change history and recovery for the applications you build.</p></div>
        <div><h2>Product</h2><ul><li><Link to="/features">Features</Link></li><li><Link to="/how-it-works">How it works</Link></li><li><Link to="/pricing">Pricing</Link></li></ul></div>
        <div><h2>Developers</h2><ul><li><Link to="/docs/getting-started">Getting started</Link></li><li><Link to="/docs/nodejs-integration">Node.js SDK</Link></li><li><a href="/api/docs/">API reference</a></li></ul></div>
        <div><h2>Contact and legal</h2><ul><li><Link to="/contact">Contact</Link></li><li><Link to="/privacy">Privacy policy</Link></li><li><Link to="/terms">Terms of service</Link></li></ul></div>
      </div></footer>
    </>
  );
}
