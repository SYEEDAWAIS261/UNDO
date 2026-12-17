import { useGet } from '../../hooks/useApi.js';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { QueryView } from '../../components/Feedback.jsx';
import { BarList, DailyChart } from '../../components/Charts.jsx';
import { FilterSelect, ProjectFilter, useFilters } from '../../components/Lists.jsx';
import { recoveryStatusLabel } from '../../components/Status.jsx';
import { formatBytes, formatNumber, OPERATION_LABEL } from '../../utils/format.js';

const daysAgo = (n) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);

export default function Analytics() {
  const [f, set] = useFilters({ days: '30' });
  const custom = f.days === 'custom';
  const from = custom ? f.from : daysAgo(Number(f.days) - 1);
  const to = custom ? f.to : undefined;
  const query = useGet('/usage/analytics', { projectId: f.projectId, from, to }, { keep: true });
  return (
    <>
      <PageHead title="Analytics">Calculated from your stored history. Days are in UTC.</PageHead>
      <div className="filters">
        <ProjectFilter value={f.projectId} onChange={(projectId) => set({ projectId })} />
        <FilterSelect label="Period" value={f.days} onChange={(days) => set({ days, ...(days === 'custom' ? { from: daysAgo(29), to: daysAgo(0) } : { from: '', to: '' }) })} options={[['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last 12 months'], ['custom', 'Custom']]} />
        {custom && <><label>From<input type="date" className="form-control" value={f.from || ''} max={f.to} onChange={(e) => e.target.value && set({ from: e.target.value })} /></label><label>To<input type="date" className="form-control" value={f.to || ''} min={f.from} onChange={(e) => e.target.value && set({ to: e.target.value })} /></label></>}
      </div>
      <QueryView query={query} rows={10}>{({ totals: t, daily, operations, projects, recoveryStatus, topActors }) => (
        <div className="sections" style={{ opacity: query.isPlaceholderData ? 0.6 : 1 }}>
          <div className="figures three">
            {[['Changes captured', formatNumber(t.events)], ['Restores completed', formatNumber(t.recoveriesSucceeded)], ['Restores failed or in conflict', formatNumber(t.recoveriesFailed)], ['Incidents', formatNumber(t.incidents)], ['API requests', formatNumber(t.apiRequests)], ['History added', formatBytes(t.bytesAdded)]].map(([label, value]) => <div key={label}><dl className="m-0"><dt>{label}</dt><dd className="num">{value}</dd></dl></div>)}
          </div>
          <DailyChart title="Changes per day" data={daily} series={[{ key: 'events', name: 'Changes', color: '#33405c' }]} />
          <div className="halves">
            <DailyChart short title="Restores per day" data={daily} series={[{ key: 'recoveriesSucceeded', name: 'Completed', color: '#1a6e45' }, { key: 'recoveriesFailed', name: 'Failed or conflict', color: '#c9564c' }]} />
            <DailyChart short title="Incidents per day" data={daily} series={[{ key: 'incidents', name: 'Incidents', color: '#33405c' }]} />
            <DailyChart short title="API requests per day" data={daily} series={[{ key: 'apiRequests', name: 'Requests', color: '#33405c' }]} />
            <DailyChart short title="History added per day" data={daily} format={formatBytes} series={[{ key: 'bytes', name: 'Stored', color: '#33405c' }]} />
            <Panel title="Changes by type"><div className="panel-body"><BarList rows={operations.map((o) => ({ key: o.operation, label: OPERATION_LABEL[o.operation], value: o.count }))} /></div></Panel>
            <Panel title="Restores by status"><div className="panel-body"><BarList className="status-bars" rows={recoveryStatus.map((s) => ({ key: s.status, label: recoveryStatusLabel(s.status), value: s.count }))} /></div></Panel>
            <Panel title="Changes by project"><div className="panel-body"><BarList rows={projects.map((p) => ({ key: p.projectId, label: p.name, value: p.count }))} /></div></Panel>
            <Panel title="Most active people and systems"><div className="panel-body"><BarList rows={topActors.map((a) => ({ key: a.id, label: a.name || a.id, value: a.count }))} /></div></Panel>
          </div>
        </div>
      )}</QueryView>
    </>
  );
}
