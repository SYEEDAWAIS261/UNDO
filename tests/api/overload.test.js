// Load shedding (Phase 1, E2): past the limit, new requests are refused at once with 503 and
// Retry-After, nothing behind the guard runs for them, and finished or aborted requests free their slot.
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { overloadGuard } from '../../apps/api/src/middleware/overload.js';
import { errorHandler } from '../../apps/api/src/middleware/errors.js';

function app(limit) {
  const guard = overloadGuard(limit);
  const gates = [];
  let reached = 0;
  const a = express();
  a.use(guard);
  a.get('/slow', async (_req, res) => { reached += 1; await new Promise((r) => { gates.push(r); }); res.json({ ok: true }); });
  a.get('/fast', (_req, res) => { reached += 1; res.json({ ok: true }); });
  a.use(errorHandler);
  return { a, guard, open: () => gates.splice(0).forEach((r) => r()), reached: () => reached };
}

describe('the overload guard', () => {
  it('refuses requests past the limit with 503 SERVER_BUSY and Retry-After, before they run', async () => {
    const { a, guard, open, reached } = app(2);
    const server = a.listen(0);
    const http = request(server);
    const slow = [http.get('/slow').then((r) => r), http.get('/slow').then((r) => r)];
    while (guard.inFlight() < 2) await new Promise((r) => { setTimeout(r, 5); });
    const busy = await http.get('/fast');
    expect(busy.status).toBe(503);
    expect(busy.headers['retry-after']).toBe('1');
    expect(busy.body.error.code).toBe('SERVER_BUSY');
    expect(reached()).toBe(2);
    open();
    expect((await Promise.all(slow)).map((r) => r.status)).toEqual([200, 200]);
    expect(guard.inFlight()).toBe(0);
    expect((await http.get('/fast')).status).toBe(200);
    server.close();
  });

  it('frees the slot of a request whose client went away', async () => {
    const { a, guard, open } = app(1);
    const server = a.listen(0);
    const { port } = server.address();
    const controller = new AbortController();
    const aborted = fetch(`http://127.0.0.1:${port}/slow`, { signal: controller.signal }).catch(() => 'aborted');
    while (guard.inFlight() < 1) await new Promise((r) => { setTimeout(r, 5); });
    controller.abort();
    expect(await aborted).toBe('aborted');
    for (let i = 0; i < 100 && guard.inFlight() > 0; i += 1) await new Promise((r) => { setTimeout(r, 10); });
    expect(guard.inFlight()).toBe(0);
    open();
    server.closeAllConnections();
    server.close();
  });
});
