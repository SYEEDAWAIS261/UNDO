const number = new Intl.NumberFormat('en-US');
export const formatNumber = (n) => number.format(n ?? 0);

export function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
}

let timeZone;
export const setTimeZone = (tz) => { timeZone = tz && tz !== 'UTC' ? tz : undefined; };
export const formatDate = (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone }) : '–');
export const formatDay = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
export function timeAgo(d) {
  if (!d) return 'Never';
  const seconds = (new Date(d).getTime() - Date.now()) / 1000;
  const abs = Math.abs(seconds);
  if (abs < 45) return 'Just now';
  for (const [unit, size, limit] of [['minute', 60, 3600], ['hour', 3600, 86400], ['day', 86400, 30 * 86400]]) if (abs < limit) return relative.format(Math.round(seconds / size), unit);
  return formatDate(d).slice(0, -7);
}

export const plural = (n, one, many = `${one}s`) => `${formatNumber(n)} ${n === 1 ? one : many}`;
export const sentence = (s) => { const t = String(s || '').replace(/_/g, ' ').toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); };

export const OPERATION_LABEL = { CREATE: 'Created', UPDATE: 'Updated', DELETE: 'Deleted', BULK_UPDATE: 'Updated in bulk', BULK_DELETE: 'Deleted in bulk', RESTORE: 'Restored' };

const APPROVAL_LABEL = { owner: 'Project owners', member: 'Project owners and members', two_person: 'An owner who did not make the request' };
export const approvalLabel = (v) => APPROVAL_LABEL[v];

export function describeWindow(seconds) {
  if (seconds % 3600 === 0) return plural(seconds / 3600, 'hour');
  if (seconds % 60 === 0) return plural(seconds / 60, 'minute');
  return plural(seconds, 'second');
}

export const planLimit = (value, unit) => (value === null ? `Unlimited ${unit}` : `${formatNumber(value)} ${unit}`);
