import { Link, useSearchParams } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { useGet } from '../hooks/useApi.js';
import { formatNumber, OPERATION_LABEL, timeAgo, formatDate } from '../utils/format.js';

/** Filters live in the URL, so a filtered list can be shared and survives going back. */
export function useFilters(defaults = {}) {
  const [params, setParams] = useSearchParams();
  const values = { ...defaults, ...Object.fromEntries(params) };
  // Starts from the address as it is now, not from the last render: the router renders a URL change
  // later (in a transition), so a change made before that render would bring cleared filters back.
  const set = (patch) => setParams(() => {
    const next = new URLSearchParams(window.location.search);
    if (!('page' in patch)) next.delete('page');
    for (const [k, v] of Object.entries(patch)) { if (v === '' || v === null || v === undefined || v === defaults[k]) next.delete(k); else next.set(k, v); }
    return next;
  }, { replace: true });
  return [values, set];
}

export const FilterSelect = ({ label, value = '', onChange, options }) => (
  <label>{label}<select className="form-select" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>{options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}</select></label>
);

export function ProjectFilter({ value, onChange, all = true }) {
  const { data = [] } = useGet('/projects');
  return <FilterSelect label="Project" value={value} onChange={onChange} options={[...(all ? [['', 'All projects']] : []), ...data.map((p) => [p.id, p.name])]} />;
}

/** columns: [{ label, render, right }]. On phones each row becomes a labelled block. */
export function DataTable({ columns, rows, rowKey = (r) => r.id, caption }) {
  return (
    <div className="table-wrap">
      <table className="data-table blocks">
        {caption && <caption className="visually-hidden">{caption}</caption>}
        <thead><tr>{columns.map((c) => <th key={c.label} scope="col" className={c.right ? 'right' : ''}>{c.hideLabel ? <span className="visually-hidden">{c.label}</span> : c.label}</th>)}</tr></thead>
        <tbody>{rows.map((r) => <tr key={rowKey(r)}>{columns.map((c) => <td key={c.label} data-label={c.hideLabel ? '' : c.label} className={c.right ? 'right num' : ''}>{c.render(r)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

export function Pager({ meta, onPage }) {
  if (!meta || meta.total <= meta.limit) return null;
  const pages = Math.ceil(meta.total / meta.limit);
  return (
    <nav className="table-foot" aria-label="Pages">
      <span>Page {meta.page} of {formatNumber(pages)}</span>
      <div className="row-flex">
        <Button size="sm" variant="outline" disabled={meta.page <= 1} onClick={() => onPage(meta.page - 1)}>Previous</Button>
        <Button size="sm" variant="outline" disabled={meta.page >= pages} onClick={() => onPage(meta.page + 1)}>Next</Button>
      </div>
    </nav>
  );
}

export const Time = ({ value }) => <time dateTime={value} title={formatDate(value)} className="nowrap">{timeAgo(value)}</time>;
export const Operation = ({ value }) => <span className={`op ${value}`}>{OPERATION_LABEL[value]}</span>;

export const recordPath = (e) => `/app/records/${e.projectId}/${encodeURIComponent(e.resource)}/${encodeURIComponent(e.resourceId)}`;
export function RecordName({ item, to }) {
  const name = item.resourceLabel || item.resourceId;
  return <>{to ? <Link to={to}>{name}</Link> : <strong style={{ fontWeight: 600 }}>{name}</strong>}<span className="sub">{item.resource}{item.resourceLabel ? ` ${item.resourceId}` : ''}{item.labelHidden ? ', name hidden: marked private' : ''}</span></>;
}
