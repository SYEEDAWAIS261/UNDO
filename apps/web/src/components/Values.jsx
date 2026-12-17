/*
 * The past is blue: pass `past` for every value that comes from history. Values arrive as JSON
 * data and are rendered as text only.
 */
export function Value({ value, exists = true, past = false }) {
  if (!exists) return <span className="value absent">Not set</span>;
  const className = `value ${past ? 'past' : ''}`;
  if (value === null) return <span className="value absent">null</span>;
  if (value === '') return <span className="value absent">Empty text</span>;
  if (typeof value === 'object') return <pre className={className} tabIndex={0}>{JSON.stringify(value, null, 2)}</pre>;
  return <span className={className}>{typeof value === 'number' ? value.toLocaleString('en-US', { maximumFractionDigits: 20 }) : String(value)}</span>;
}

const short = (v) => {
  const text = typeof v === 'object' && v !== null ? JSON.stringify(v) : typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 20 }) : String(v);
  return text.length > 48 ? `${text.slice(0, 46)}…` : text || '""';
};

/** One line per change, for lists. */
export function ChangeSummary({ event, max = 3 }) {
  if (event.operation === 'CREATE' || event.operation.endsWith('DELETE')) return null;
  const changes = event.changes || [];
  return (
    <div>
      {changes.slice(0, max).map((c) => (
        <div key={c.field} className="diff-line">
          <span>{c.field}</span>
          <span className="value past">{'before' in c ? short(c.before) : 'not set'}</span><span className="text-muted" aria-label="changed to">to</span>
          <span className="value">{'after' in c ? short(c.after) : 'removed'}</span>
        </div>
      ))}
      {changes.length > max && <span className="sub">and {changes.length - max} more</span>}
    </div>
  );
}

/** Full before and after table, with the current value when it is known. */
export function ChangeTable({ changes, beforeLabel = 'Before', afterLabel = 'After', showCurrent = false }) {
  return (
    <div className="table-wrap">
      <table className="changes">
        <thead><tr><th scope="col">Field</th><th scope="col">{beforeLabel}</th><th scope="col">{afterLabel}</th>{showCurrent && <th scope="col">Now</th>}</tr></thead>
        <tbody>
          {changes.map((c) => (
            <tr key={c.field}>
              <th scope="row">{c.field}</th>
              <td data-label={beforeLabel}><Value past exists={'before' in c} value={c.before} /></td>
              <td data-label={afterLabel}><Value past={showCurrent} exists={'after' in c} value={c.after} /></td>
              {showCurrent && <td data-label="Now"><Value exists={'current' in c} value={c.current} /></td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
