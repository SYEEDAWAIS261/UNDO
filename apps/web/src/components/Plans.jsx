import Check from '@mui/icons-material/Check';
import { planLimit } from '../utils/format.js';

export function formatPrice(price) {
  if (price?.amount === null || price?.amount === undefined) return 'Custom';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: price.currency || 'USD', maximumFractionDigits: price.amount % 1 ? 2 : 0 }).format(price.amount);
}

const single = (value, one, many) => planLimit(value, value === 1 ? one : many);

/** Limits come from the API, so the page always matches what the server enforces. */
export function PlanGrid({ plans, current, action }) {
  return (
    <div className="plans">{plans.map((p) => (
      <div key={p.key} className={`plan ${p.key === current ? 'current' : ''}`}>
        <div><h3>{p.name}</h3><p className="text-muted mt-1">{p.description}</p></div>
        <div className="price">{formatPrice(p.price)}{p.price?.amount > 0 && <small> per month</small>}</div>
        <ul>
          {[single(p.limits.projects, 'project', 'projects'), planLimit(p.limits.monthlyEvents, 'events per month'), `${p.limits.retentionDays === null ? 'Custom history retention' : `${p.limits.retentionDays} days of history`}`, single(p.limits.membersPerProject, 'member per project', 'members per project'), planLimit(p.limits.detectionRules, 'detection rules per project'), ...p.features].map((f) => <li key={f}><Check aria-hidden="true" />{f}</li>)}
        </ul>
        {action(p)}
      </div>
    ))}</div>
  );
}
