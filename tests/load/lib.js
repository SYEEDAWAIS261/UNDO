// Shared parts of the load test. Node.js built-ins and the SDK only.
import { spawn } from 'node:child_process';

export class LoadError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Refuses any target that does not say it is a test installation (TEST_INSTALLATION=true on the API,
 * reported by /health/live). A load test must never run against real customers' data.
 */
export async function assertTestInstallation(origin, fetchImpl = fetch) {
  let body;
  try {
    const res = await fetchImpl(`${origin.replace(/\/$/, '')}/health/live`);
    body = await res.json();
  } catch (error) {
    throw new LoadError('TARGET_UNREACHABLE', `${origin}/health/live did not answer: ${error.message}`);
  }
  if (body?.testInstallation !== true) {
    throw new LoadError('NOT_A_TEST_INSTALLATION', `Refused: ${origin} does not report TEST_INSTALLATION=true. Load tests run only against test installations`);
  }
}

/** A signed-in person's calls to the API. Throws LoadError with the API's code on failure. */
/** Answers UNDO gives before doing any work, so the same request can be sent again safely. */
const REFUSED_BEFORE_WORK = new Set(['SERVER_BUSY', 'RATE_LIMITED']);
/** DATABASE_UNAVAILABLE on a change may come after part of it was saved: only reads are sent again. */
const sendAgain = (code, method) => REFUSED_BEFORE_WORK.has(code) || (code === 'DATABASE_UNAVAILABLE' && method === 'GET');

export function userApi(origin, token, { attempts = 30, fetchImpl = fetch } = {}) {
  const base = `${origin.replace(/\/$/, '')}/api/v1`;
  return async (method, path, body) => {
    for (let attempt = 1; ; attempt += 1) {
      const res = await fetchImpl(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json.data;
      const code = json.error?.code || `HTTP_${res.status}`;
      if (sendAgain(code, method) && attempt < attempts) {
        await sleep(Math.min(Number(res.headers.get('retry-after')) || 1, 5) * 1000);
        continue;
      }
      throw new LoadError(code, `${method} ${path}: ${json.error?.message || res.status}`);
    }
  };
}

/** Percentiles of a list of numbers, in the list's unit. */
export function percentiles(values, points = [50, 95, 99]) {
  if (!values.length) return Object.fromEntries(points.map((p) => [`p${p}`, null]));
  const sorted = Float64Array.from(values).sort();
  return Object.fromEntries(points.map((p) => [`p${p}`, Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] * 10) / 10]));
}

/**
 * Open-loop pacing: work is started on a fixed schedule, whatever the answers' speed, and each
 * latency is measured from the moment the work was DUE, not from when it started. A slow server
 * therefore shows up as latency and backlog instead of quietly lowering the rate.
 * `take()` returns a unit of work or null when none is ready (then the slot waits: generator backlog).
 * The run ends at durationMs (plus a second of grace) even when slots could not be filled; those are
 * reported as unissuedSlots, so a generator that cannot keep up lowers the measured rate visibly.
 */
export async function openLoop({ rate, durationMs, take, run, maxInFlight = 2000, tickMs = 5, graceMs = 1000 }) {
  const started = performance.now();
  const due = (i) => started + (i * 1000) / rate;
  const total = Math.floor((rate * durationMs) / 1000);
  const inFlight = new Set();
  let issued = 0;
  let waitedSlots = 0;
  let maxLagMs = 0;
  while (issued < total && performance.now() < started + durationMs + graceMs) {
    const now = performance.now();
    while (issued < total && due(issued) <= now && inFlight.size < maxInFlight) {
      const unit = take();
      if (!unit) { waitedSlots += 1; break; }
      const dueAt = due(issued);
      maxLagMs = Math.max(maxLagMs, now - dueAt);
      issued += 1;
      const task = run(unit, dueAt).finally(() => inFlight.delete(task));
      inFlight.add(task);
    }
    await sleep(tickMs);
  }
  // Until the last answer: the rate counts only work that UNDO acknowledged.
  await Promise.allSettled(inFlight);
  const elapsedMs = performance.now() - started;
  return { issued, unissuedSlots: total - issued, elapsedMs, waitedSlots, maxStartLagMs: Math.round(maxLagMs) };
}

/** Samples /admin/health (and `docker stats` when compose files are given) until stopped. */
export function startMonitor({ api, compose = [], everyMs = 1000 }) {
  const samples = [];
  const docker = [];
  let stopped = false;
  const loop = (async () => {
    let lastDocker = 0;
    while (!stopped) {
      const at = Date.now();
      try {
        const h = await api('GET', '/admin/health');
        samples.push({ at, queued: h.jobs.queued, running: h.jobs.running, dead: h.jobs.dead, oldestWaitingJobSeconds: h.oldestWaitingJobSeconds, memoryMb: h.memoryMb, loadAverage: h.loadAverage, dbLatencyMs: h.databaseLatencyMs, workersUp: (h.workers || []).filter((w) => w.up).length });
      } catch (error) {
        samples.push({ at, error: error.code || error.message });
      }
      if (compose.length && at - lastDocker >= 2000) {
        lastDocker = at;
        docker.push({ at, stats: await dockerStats(compose).catch(() => null) });
      }
      await sleep(Math.max(0, everyMs - (Date.now() - at)));
    }
  })();
  return { samples, docker, stop: async () => { stopped = true; await loop; } };
}

function dockerStats(compose) {
  return new Promise((resolve, reject) => {
    const ps = spawn('docker', ['compose', ...compose.flatMap((f) => ['-f', f]), 'ps', '-q'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let ids = '';
    ps.stdout.on('data', (d) => { ids += d; });
    ps.on('close', (code) => {
      const list = ids.split('\n').filter(Boolean);
      if (code !== 0 || !list.length) { reject(new Error('docker compose ps failed')); return; }
      const st = spawn('docker', ['stats', '--no-stream', '--format', '{{json .}}', ...list], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      st.stdout.on('data', (d) => { out += d; });
      st.on('close', () => resolve(out.split('\n').filter(Boolean).map((l) => { const s = JSON.parse(l); return { name: s.Name, cpu: s.CPUPerc, memory: s.MemUsage }; })));
    });
  });
}

/** Restarts a compose service, for the fault "the API restarts during the load". */
export function restartService(compose, service) {
  return new Promise((resolve) => {
    const child = spawn('docker', ['compose', ...compose.flatMap((f) => ['-f', f]), 'restart', service], { stdio: 'ignore' });
    child.on('close', (code) => resolve(code === 0));
  });
}

/**
 * A fetch that loses some answers: the request reaches UNDO and is processed, then the client sees a
 * network error and retries with the same idempotency key. Duplicates must not appear.
 */
export function lossyFetch(rate, counter, random = Math.random) {
  return async (url, init) => {
    const res = await fetch(url, init);
    if (rate > 0 && random() < rate && init?.method === 'POST' && String(url).includes('/events')) {
      counter.lostAnswers += 1;
      await res.arrayBuffer().catch(() => {});
      throw new TypeError('fetch failed (answer lost on purpose by the load test)');
    }
    return res;
  };
}

export function parseArgs(argv, spec) {
  const out = { ...spec.defaults };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new LoadError('USAGE', `Unexpected argument "${a}"`);
    const name = a.slice(2);
    if (spec.flags.includes(name)) out[name] = true;
    else if (spec.values.includes(name)) {
      if (i + 1 >= argv.length) throw new LoadError('USAGE', `--${name} needs a value`);
      out[name] = argv[++i];
    } else throw new LoadError('USAGE', `Unknown option --${name}`);
  }
  return out;
}
