// A guard: every route is classified by what it can show of history. A new route that could
// return historical values fails this test until it is classified, and masked where it must be.
// privacy.test.js checks the "history" routes against a known secret.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { routes } from '../../apps/api/src/routes/index.js';

/** Routes that show values, labels or snapshots from history: masked, and fail-closed. */
const HISTORY = new Set([
  'GET /events', 'GET /events/export', 'GET /events/:id', 'GET /events/:id/compare',
  'GET /resources/:resource/:resourceId/history', 'GET /resources/:resource/:resourceId/compare',
  'POST /recovery/preview', 'POST /recovery/requests', 'GET /recovery/requests', 'GET /recovery/requests/:id',
  'POST /recovery/requests/:id/approve', 'POST /recovery/requests/:id/cancel', 'POST /recovery/batches/:id/approve',
  'GET /incidents/:id', 'POST /incidents/:id/restore', 'GET /dashboard',
  'POST /integrations/restores/claim', // the instruction: revalidated, with privatePaths, never values UNDO hid
]);
/** Routes that answer the caller with what the caller itself sent. */
const OWN = new Set(['POST /events', 'POST /events/batch', 'POST /events/:id/commit', 'POST /events/:id/fail', 'POST /events/:id/cancel', 'POST /integrations/restores/:id/result']);
/** Routes about history that show only counts, ids, codes and fixed texts. */
const METADATA = new Set([
  'GET /incidents', 'POST /incidents', 'POST /incidents/:id/acknowledge', 'POST /incidents/:id/investigate', 'POST /incidents/:id/resolve', 'POST /incidents/:id/dismiss',
  'GET /usage', 'GET /usage/analytics', 'GET /notifications', 'POST /notifications/read-all', 'POST /notifications/:id/read',
  'GET /projects/:id', 'GET /projects/:id/audit', 'GET /projects/:id/webhook/deliveries', 'GET /admin/jobs', 'GET /admin/overview', 'GET /admin/projects', 'GET /dev/outbox',
]);
/** Tags whose routes never touch history. */
const UNRELATED = new Set(['Auth', 'Account', 'Team', 'Billing', 'Site', 'Two-factor', 'Security', 'Contact', 'Credentials', 'Detection', 'Projects', 'Integrations', 'Platform administration', 'Development']);

const name = (r) => `${r.method.toUpperCase()} ${r.path}`;

describe('route privacy classification', () => {
  it('classifies every route that could show history', () => {
    const unclassified = routes.filter((r) => {
      const n = name(r);
      if (HISTORY.has(n) || OWN.has(n) || METADATA.has(n)) return false;
      return !UNRELATED.has(r.tag);
    }).map(name);
    expect(unclassified).toEqual([]);
  });

  it('lists only routes that exist', () => {
    const all = new Set(routes.map(name));
    for (const n of [...HISTORY, ...OWN, ...METADATA]) expect(all.has(n), n).toBe(true);
  });

  it('keeps the published API description in step with the routes', () => {
    const spec = JSON.parse(readFileSync(new URL('../../apps/docs/api/openapi.json', import.meta.url)));
    const documented = new Set(Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p.replace(/\{(\w+)\}/g, ':$1')}`)));
    const missing = routes.filter((r) => r.tag !== 'Development' && !documented.has(name(r))).map(name); // development routes are not served in production
    expect(missing).toEqual([]);
  });

  it('documents the fields a connector reports about skipped and private fields', () => {
    const spec = JSON.stringify(JSON.parse(readFileSync(new URL('../../apps/docs/api/openapi.json', import.meta.url))));
    for (const word of ['skippedFields', 'redactedFields', 'privateChecks']) expect(spec).toContain(word);
  });
});
