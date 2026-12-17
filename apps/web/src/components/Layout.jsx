import { useEffect } from 'react';
import { Link } from 'react-router-dom';

export function useTitle(title) {
  useEffect(() => { document.title = title ? `${title} | UNDO` : 'UNDO'; }, [title]);
}

/** crumbs: [[label, path], ...]. The page title is added as the last entry. */
export function PageHead({ title, crumbs = [], actions, children }) {
  useTitle(typeof title === 'string' ? title : undefined);
  return (
    <>
      {crumbs.length > 0 && (
        <nav aria-label="Breadcrumb"><ol className="crumbs">
          {crumbs.map(([label, to]) => <li key={to}><Link to={to}>{label}</Link></li>)}
          <li aria-current="page" className="truncate">{title}</li>
        </ol></nav>
      )}
      <div className="page-head">
        <div style={{ minWidth: 0 }}><h1>{title}</h1>{children && <div className="lead-text">{children}</div>}</div>
        {actions && <div className="row-flex">{actions}</div>}
      </div>
    </>
  );
}

export function Panel({ title, text, actions, children, className = '' }) {
  return (
    <section className={`panel ${className}`}>
      {(title || actions) && <div className="panel-head"><div><h2>{title}</h2>{text && <p>{text}</p>}</div>{actions && <div className="row-flex">{actions}</div>}</div>}
      {children}
    </section>
  );
}
