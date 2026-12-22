# Load and reliability testing

`tests/load/run.js` (`npm run load`) drives a **test installation** with signed SDK traffic and then checks, in the database, that every acknowledged change was stored exactly once, in order, with the right final state. It also measures restore latency and watches the installation while it runs.

The first target: **200 events per second for 5 minutes on one API instance with 2 CPUs**, with nothing lost or doubled, the job backlog drained within 60 seconds, and every restore verified.

## Where it may run

A load run creates a project and API keys, sends tens of thousands of events and lifts a plan limit for its duration, so it refuses any installation that does not say it is a test one:

- `GET /health/live` must answer `"testInstallation": true`. That is set with `TEST_INSTALLATION=true`, which the test overlay `infrastructure/docker/docker-compose.test.yml` does. A production process with it on logs a warning at start-up.
- The account must be a platform administrator **without** two-factor authentication, made for the test (`create-admin.js`, see DEPLOYMENT.md). Its password comes from `LOAD_PASSWORD`, never from the command line.
- The organization's plan must allow one more project.
- `LOAD_MONGODB_URI` gives the integrity check read access to the database. It only reads.

Start a test stack:

```bash
docker compose -f infrastructure/docker/docker-compose.prod.yml -f infrastructure/docker/docker-compose.test.yml \
  --env-file .env.test up -d --build --wait
```

`.env.test` needs `JWT_SECRET` and `ENCRYPTION_KEY` of its own, never production's. The overlay publishes MongoDB on `127.0.0.1:27019` for the checks, raises the rate limits, and limits the API container to `API_CPUS` (2 by default).

## A run

```bash
LOAD_PASSWORD='...' LOAD_MONGODB_URI='mongodb://127.0.0.1:27019/?directConnection=true' \
  npm run load -- --target http://localhost:8080 --email load@example.com --out ./load-results
```

1. **Throughput and order.** An open-loop schedule sends `--rate` events per second for `--duration` seconds, over `--records` records and `--clients` API keys. Each record's changes are sent one after another, so their order is known. The schedule does not slow down when answers are slow, and latency is measured from the moment an event was due, so a slow installation shows up as latency instead of being hidden.
2. **Contention.** `--writers` clients change `--hot` records at the same time, `--updates` changes in all. Nothing may be lost or doubled, and versions must have no gaps.
3. **Restores.** `--restores` changes are previewed, requested and approved. An SDK restore worker applies them. It reports approval-to-pick-up and approval-to-verified times.

Then it waits for the job backlog to drain, compares the database with what was acknowledged, deletes the project (keep it with `--keep`) and puts the plan limit back. Ctrl+C or SIGTERM also deletes the project and puts the limit back, after first stopping the load traffic. If the limit cannot be put back, the run says so; set it again under **Platform administration → Plans**.

| Option | Default | Meaning |
| --- | --- | --- |
| `--rate` | 200 | Events per second |
| `--duration` | 300 | Seconds |
| `--records` | 2000 | Records the events are spread over |
| `--batch` | 1 | Events per request (1 to send them one by one) |
| `--clients` | 4 | API keys (one SDK client each) |
| `--writers`, `--hot`, `--updates` | 8, 10, 400 | Contention phase |
| `--restores` | 100 | Restores in the last phase |
| `--lost-answers` | 0 | Share of event answers dropped after UNDO processed them (fault injection) |
| `--restart-api` | off | Seconds into the run to restart the API container (needs `--compose`) |
| `--compose` | none | Compose files, comma-separated: enables the restart and container statistics |
| `--mongo-db` | undo | Database name for the integrity check |
| `--drain-limit` | 60 | Seconds the job backlog may take to drain |
| `--min-rate-share` | 0.98 | Share of `--rate` that must be reached |
| `--out` | load-results | Folder for `load-report.json` and `load-report.md` |

## Faults

- **Lost answers** (`--lost-answers 0.02`): the event reaches UNDO and is stored, then the client sees a network error and retries with the same idempotency key. A duplicate in the check means retries are not safe.
- **API restart** (`--restart-api 60`): the API container restarts during the run. Requests in flight fail and are retried; nothing acknowledged may be missing afterwards.
- **Overload**: at a rate above what the installation can take, the API refuses new requests past `MAX_INFLIGHT_REQUESTS` (256 per process by default) with 503 and `Retry-After`, before doing any work, instead of growing until it runs out of memory. SDKs retry those answers. The run then fails on rate, and still checks that nothing was lost or doubled.

## Reading the result

The run **passes** only if all four hold: the rate reached, nothing lost or doubled, the backlog drained in time, and every restore verified. Exit codes: 0 passed, 1 failed or refused.

The report also has p50/p95/p99 capture latency, retries, most jobs waiting and the oldest wait, the workers reporting, API memory and load average (from **System health**, every second), and with `--compose` the containers' CPU and memory.

**What a result says.** The 200 events/s target holds for one API instance with 2 CPUs of its own, with MongoDB and the load generator on other machines. A run where they share CPUs measures the shared machine. Each event costs the database about 23 operations (counters, credential and project bookkeeping, the event, its state in a transaction, usage and the detection job), so MongoDB's capacity usually decides the result before the API does.

Measured so far (22 December 2026), on a 2-CPU workspace with the API, MongoDB (one-node replica set) and the generator all on the same 2 CPUs, not the benchmark machine:

- Sequential capture: about 23 events/s, median 42 ms per event.
- Saturation: about 65 to 78 events/s with 8 to 32 clients at once, both CPUs busy (API about 64%, MongoDB about 73%).
- A full run at 200/s for 60 s with 1% lost answers: rate not reached; nothing lost or doubled; 100 of 100 restores verified; API memory at most 415 MB because of the overload limit. Before that limit was added, the same overload grew the API to 3.5 GB.

The benchmark itself has not been run on separate machines yet. The CI job *Production stack on official images* runs it on a shared runner and records the result without failing the job, and runs a must-pass test at 50/s with lost answers and an API restart.
