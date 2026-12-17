import { useState } from 'react';
import { Button } from 'react-bootstrap';
import { Value } from '../../components/Values.jsx';

const START = { name: 'HP EliteBook 840 G8', price: 58000, stock: 4, description: 'Now with charger included' };
const CHANGES = [
  { id: 3, title: 'Description updated', by: 'Bilal, today', before: { description: 'Business laptop' } },
  { id: 2, title: 'Price and stock updated', by: 'Bilal, yesterday', before: { price: 85000, stock: 10 } },
];

/** Runs entirely in the browser with example values. It is labelled as an example on the page. */
export function RecoveryDemo() {
  const [record, setRecord] = useState(START);
  const [log, setLog] = useState([]);
  const [changeId, setChangeId] = useState(2);
  const [selected, setSelected] = useState(['price']);
  const [flash, setFlash] = useState([]);
  const change = CHANGES.find((c) => c.id === changeId);
  const usable = selected.filter((f) => f in change.before && record[f] !== change.before[f]);
  const restore = () => {
    setRecord({ ...record, ...Object.fromEntries(usable.map((f) => [f, change.before[f]])) });
    setLog([{ id: Date.now(), title: `Restored ${usable.join(' and ')}` }, ...log]);
    setFlash(usable);
  };
  return (
    <div className="demo">
      <div>
        <h3>History</h3>
        <ol className="track-list">
          {log.map((l) => <li key={l.id} className="restore"><strong style={{ fontWeight: 600 }}>{l.title}</strong><div className="when">You, just now</div></li>)}
          {CHANGES.map((c) => <li key={c.id}><button type="button" className="track-item" aria-pressed={c.id === changeId} onClick={() => { setChangeId(c.id); setSelected(Object.keys(c.before).slice(0, 1)); }}><strong style={{ fontWeight: 600 }}>{c.title}</strong><div className="when">{c.by}</div></button></li>)}
          <li><strong style={{ fontWeight: 600 }}>Product created</strong><div className="when">Sara, last week</div></li>
        </ol>
      </div>
      <div>
        <h3>Product now, next to the values before the selected change</h3>
        <div className="table-wrap"><table className="changes keep">
          <thead><tr><th scope="col"><span className="visually-hidden">Restore</span></th><th scope="col">Field</th><th scope="col">Now</th><th scope="col">Before</th></tr></thead>
          <tbody>{Object.keys(START).map((field) => {
            const inChange = field in change.before;
            const same = inChange && record[field] === change.before[field];
            return (
              <tr key={field}>
                <td className="check">{inChange && <input type="checkbox" className="form-check-input" aria-label={`Restore ${field}`} disabled={same} checked={!same && selected.includes(field)} onChange={() => setSelected(selected.includes(field) ? selected.filter((f) => f !== field) : [...selected, field])} />}</td>
                <th scope="row">{field}</th>
                <td className={flash.includes(field) ? 'flash' : ''} key={`${field}-${log.length}`}><Value value={record[field]} /></td>
                <td>{inChange ? <Value past value={change.before[field]} /> : <span className="text-muted">Not part of this change</span>}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
        <div className="foot">
          <Button variant="restore" disabled={!usable.length} onClick={restore}>{usable.length ? `Restore ${usable.join(' and ')}` : 'Nothing left to restore'}</Button>
          <Button variant="outline" disabled={!log.length} onClick={() => { setRecord(START); setLog([]); setFlash([]); }}>Start over</Button>
          <span className="text-muted">An example that runs in your browser.</span>
        </div>
      </div>
    </div>
  );
}
