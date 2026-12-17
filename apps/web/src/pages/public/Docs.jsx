import { useMemo } from 'react';
import { Link, Navigate, NavLink, useNavigate, useParams } from 'react-router-dom';
import { marked } from 'marked';
import { useTitle } from '../../components/Layout.jsx';

// The files in apps/docs are part of this repository, so their HTML is trusted.
const files = import.meta.glob('../../../../docs/{guides,sdk,api}/*.md', { query: '?raw', import: 'default', eager: true });

/** File names look like 05-sdk-installation.md. The first heading is the title. */
const pages = Object.entries(files).map(([path, text]) => {
  const [, folder, order, slug] = /\/docs\/(\w+)\/(\d+)-(.+)\.md$/.exec(path);
  return { folder, order: Number(order), slug, title: /^# (.+)$/m.exec(text)[1], text };
}).sort((a, b) => a.order - b.order);
const GROUPS = [['Start', 1, 4], ['Connect your app', 5, 8], ['Record changes', 9, 12], ['History and recovery', 13, 16], ['Reference', 17, 22]]
  .map(([label, from, to]) => ({ label, items: pages.filter((p) => p.order >= from && p.order <= to) }));

export default function Docs() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const index = pages.findIndex((p) => p.slug === slug);
  const page = pages[index];
  useTitle(page?.title || 'Documentation');
  const html = useMemo(() => (page ? marked.parse(page.text) : ''), [page]);
  if (!slug) return <Navigate to={`/docs/${pages[0].slug}`} replace />;
  // Links between guides should not reload the app.
  const follow = (e) => {
    const href = e.target.closest?.('a')?.getAttribute('href');
    if (href?.startsWith('/docs/') && !e.metaKey && !e.ctrlKey) { e.preventDefault(); navigate(href); }
  };
  return (
    <div className="wrap docs-layout">
      <aside className="docs-nav">
        <select className="form-select" aria-label="Guide" value={slug} onChange={(e) => navigate(`/docs/${e.target.value}`)}>{GROUPS.map((g) => <optgroup key={g.label} label={g.label}>{g.items.map((p) => <option key={p.slug} value={p.slug}>{p.title}</option>)}</optgroup>)}</select>
        <nav aria-label="Guides">{GROUPS.map((g) => <div key={g.label}><h2>{g.label}</h2>{g.items.map((p) => <NavLink key={p.slug} to={`/docs/${p.slug}`}>{p.title}</NavLink>)}</div>)}</nav>
      </aside>
      <article>
        {page ? <div className="prose" onClick={follow} dangerouslySetInnerHTML={{ __html: html }} /> : <div className="prose"><h1>Guide not found</h1><p>Choose a guide from the list.</p></div>}
        {page && <nav className="docs-next" aria-label="More guides">{pages[index - 1] ? <Link to={`/docs/${pages[index - 1].slug}`}>Previous: {pages[index - 1].title}</Link> : <span />}{pages[index + 1] && <Link to={`/docs/${pages[index + 1].slug}`}>Next: {pages[index + 1].title}</Link>}</nav>}
      </article>
    </div>
  );
}
