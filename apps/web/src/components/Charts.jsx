import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatBytes, formatDay, formatNumber } from '../utils/format.js';
import { Panel } from './Layout.jsx';

const axis = { tick: { fill: '#5a6580', fontSize: 12 }, tickLine: false, axisLine: false };

function Tip({ active, payload, label, format }) {
  if (!active || !payload?.length) return null;
  return <div className="chart-tip"><b>{formatDay(label)}</b>{payload.map((p) => <div key={p.dataKey}>{p.name}: {format(p.value)}</div>)}</div>;
}

/**
 * Daily bars. series: [{ key, name, color }]. Several series are stacked and get a legend.
 * "Show as table" gives the same numbers without the chart.
 */
export function DailyChart({ title, text, data, series, format = formatNumber, short }) {
  const [table, setTable] = useState(false);
  const total = data.reduce((s, d) => s + series.reduce((x, k) => x + d[k.key], 0), 0);
  return (
    <Panel title={title} text={text} actions={total > 0 && <button type="button" className="btn btn-sm btn-outline" onClick={() => setTable(!table)}>{table ? 'Show as chart' : 'Show as table'}</button>}>
      <div className="panel-body">
        {total === 0 && <p className="text-muted" style={{ padding: '40px 0', textAlign: 'center' }}>Nothing in this period.</p>}
        {total > 0 && !table && (
          <>
            {series.length > 1 && <div className="legend mb-2">{series.map((s) => <span key={s.key}><i style={{ background: s.color }} />{s.name}</span>)}</div>}
            <div className={`chart ${short ? 'short' : ''}`} role="img" aria-label={`${title}. Total ${format(total)}.`}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data} margin={{ top: 6, right: 4, bottom: 0, left: -8 }} barCategoryGap={2}>
                  <CartesianGrid vertical={false} stroke="#e8ebf2" />
                  <XAxis dataKey="day" tickFormatter={formatDay} minTickGap={36} {...axis} />
                  <YAxis allowDecimals={false} width={52} tickFormatter={format === formatBytes ? formatBytes : (v) => Intl.NumberFormat('en', { notation: 'compact' }).format(v)} {...axis} />
                  <Tooltip cursor={{ fill: '#f0f2f8' }} content={<Tip format={format} />} />
                  {series.map((s, i) => <Bar key={s.key} dataKey={s.key} name={s.name} fill={s.color} stackId="a" stroke="#fff" strokeWidth={series.length > 1 ? 1 : 0} radius={i === series.length - 1 ? [3, 3, 0, 0] : 0} maxBarSize={26} isAnimationActive={false} />)}
                </BarChart>
              </ResponsiveContainer>
            </div>
          </>
        )}
        {total > 0 && table && (
          <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }} tabIndex={0}>
            <table className="data-table"><thead><tr><th>Day</th>{series.map((s) => <th key={s.key} className="right">{s.name}</th>)}</tr></thead>
              <tbody>{data.map((d) => <tr key={d.day}><td>{formatDay(d.day)}</td>{series.map((s) => <td key={s.key} className="right num">{format(d[s.key])}</td>)}</tr>)}</tbody></table>
          </div>
        )}
      </div>
    </Panel>
  );
}

/** Horizontal bars with the value written at the end. rows: [{ key, label, value }] */
export function BarList({ rows, className = '' }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.length) return <p className="text-muted">Nothing in this period.</p>;
  return <ul className={`bars ${className}`}>{rows.map((r) => <li key={r.key}><span className="truncate" title={r.label}>{r.label}</span><div className={`bar ${r.key}`} style={{ width: `${(r.value / max) * 100}%` }} /><span className="n num">{formatNumber(r.value)}</span></li>)}</ul>;
}

export function Meter({ label, used, limit }) {
  const ratio = limit ? Math.min(1, used / limit) : 0;
  return (
    <div>
      <div className="list-row mb-1"><span style={{ fontWeight: 550 }}>{label}</span><span className="text-muted num">{formatNumber(used)} of {limit === null ? 'unlimited' : formatNumber(limit)}</span></div>
      {limit !== null && <div className="meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={Math.min(used, limit)}><div className={ratio >= 1 ? 'full' : ratio >= 0.8 ? 'high' : ''} style={{ width: `${ratio * 100}%` }} /></div>}
    </div>
  );
}
