# Backup, restore and disaster recovery

UNDO's own database holds every customer's history, the stored API, webhook and two-factor secrets (encrypted with `ENCRYPTION_KEY`), and the accounts. This page covers backing it up, restoring it, and proving that a restore works.

The tools are `scripts/ops/backup.js`, `restore.js` and `drill.js`. On a server running the Compose stack they run in the `ops` container, on the stack's own network, so MongoDB never needs a published port. Elsewhere they run with `npm run backup`, `npm run restore` and `npm run drill`, with MongoDB Database Tools (`mongodump`, `mongorestore`) on `PATH` or in `MONGO_TOOLS_DIR`. With `--mode docker --compose <files>` they run the tools inside the Compose `mongo` service instead; they then first check that `MONGODB_URI` reaches the same replica set (by its `replicaSetId`) and refuse otherwise. That needs a `mongo` service that accepts `mongosh` without credentials, as the one in this repository does; for a MongoDB with credentials, use the `ops` container or local tools.

Each tool reads the connection string from `MONGODB_URI` only, never from the command line, and prints the server and database name, never the credentials. None of them prints a key, a secret or document contents.

> **Private data in backups and archives.** UNDO hides excluded and private fields when history is read, including in older events, but it does not remove them from stored events. Database backups and retention archives (`ARCHIVE_DIR`) therefore still contain values that were recorded before a field became private. Keep them as protected as the database. Secure erasure from backups is not available.

## The backup key

Backups are encrypted with `BACKUP_ENCRYPTION_KEY`, a key of their own:

```bash
openssl rand -hex 32
```

- It must be 64 hex characters. The tools refuse `ENCRYPTION_KEY` or any key in `ENCRYPTION_PREVIOUS_KEYS`, so a leaked backup key never opens stored secrets, and the reverse.
- Keep it in your secret manager, **apart from the backups**, and back it up. A backup cannot be read without the key it was made with.
- The API and the worker never need it. Give it only to the place that runs backups and restores.
- To change it, make new backups with the new key and keep the old key for as long as you keep backups made with it.

A restored database also needs the **encryption keys** its stored secrets were made with (see *Keys after a restore*). Keep every `ENCRYPTION_KEY` you have used for as long as you keep backups from its time.

## Making a backup

On a Compose server, from the project root:

```bash
docker compose -f infrastructure/docker/docker-compose.prod.yml --env-file .env.production \
  --profile ops run --rm ops scripts/ops/backup.js --out /backups
```

`/backups` is the `backups` folder in the project root (change it with `BACKUP_DIR`). `BACKUP_ENCRYPTION_KEY` must be in `.env.production` or the environment. The `ops` image is built on first use; build it again after an upgrade with `--profile ops build ops`.

Elsewhere:

```bash
MONGODB_URI='mongodb://...' BACKUP_ENCRYPTION_KEY=... npm run backup -- --out ./backups [--db undo]
```

It writes two files, readable by their owner only:

| File | Contents |
| --- | --- |
| `<id>.undo-backup` | The `mongodump` archive (gzip), encrypted with AES-256-GCM. Any change to it is detected |
| `<id>.manifest.json` | Signed with the backup key. Per collection: document count, checksum and index names; the ids of the encryption keys the stored secrets need (an id is a one-way hash, not the key); the archive's size and SHA-256; times; UNDO's version and commit; the server and database name |

**Consistency.** The tool records the database before and after the dump. If anything was written meanwhile, the manifest says `"consistent": false` and the command exits with 3. Such a backup restores, but collections may be from slightly different moments, and a restore can only check that every collection and index is there. For an exact backup, stop writes for the minute it takes:

```bash
docker compose -f infrastructure/docker/docker-compose.prod.yml --env-file .env.production stop api worker
# the backup command above
docker compose -f infrastructure/docker/docker-compose.prod.yml --env-file .env.production start api worker
```

While the API is stopped, changes in customers' systems are not recorded: an SDK in `failMode: 'closed'` (the default) makes their write fail, so they can retry it later; one in `'open'` lets the write go through without a history entry. The dashboard is unavailable too. Where that is not acceptable, use your database host's snapshots (MongoDB Atlas backups, or file-system snapshots of the replica set) as the main backup, and these tools for exact copies and for drills.

Exit codes: 0 done and consistent, 3 done but taken during writes, 1 refused or failed (nothing usable written).

**Where to keep backups.** Copy both files off the server (object storage with versioning, another region). Keep at least one backup from before every upgrade. The files are encrypted, but treat them as confidential anyway.

## Checking a backup without restoring it

`restore.js` checks the manifest's signature, the archive's SHA-256 and the encryption tag before it writes anything. A damaged, altered or swapped file, or the wrong key, is refused (`ARCHIVE_DAMAGED`, `MANIFEST_INVALID`, `MANIFEST_MISMATCH`) and nothing is written. The drill (below) goes further and proves a backup restores into a working installation.

## Restoring

A restore goes into a **new** database by default, next to the live one:

```bash
docker compose -f infrastructure/docker/docker-compose.prod.yml --env-file .env.production \
  --profile ops run --rm ops scripts/ops/restore.js --backup /backups/<id>.undo-backup --target-db undo_restored
```

Elsewhere: `MONGODB_URI=... BACKUP_ENCRYPTION_KEY=... npm run restore -- --backup ./backups/<id>.undo-backup --target-db undo_restored`.

It refuses a target database that already has collections, and the backup's own database on the same server. Then:

1. The archive is checked and decrypted into a private temporary folder, removed afterwards.
2. `mongorestore` writes it under the target name.
3. Every collection is compared with the manifest: count, checksum and indexes (exactly for a consistent backup; presence of every collection and index otherwise).
4. The key ids the stored secrets need are compared with `ENCRYPTION_KEY` and `ENCRYPTION_PREVIOUS_KEYS` in this environment.

| Exit code | Meaning |
| --- | --- |
| 0 | Restored and verified |
| 2 | Restored, but the copy differs from the manifest. Do not use it; the report lists the differences |
| 4 | Restored and verified, but keys its secrets need are not configured. See *Keys after a restore* |
| 1 | Refused or failed before writing |

**Switching to the restored database.** Stop the API and the worker, set the database name in `MONGODB_URI` to the restored one (in `.env.production`, or with `MONGODB_URI=` for the Compose stack), and start them. The old database stays untouched until you remove it, so going back is the same change in reverse.

**Replacing the live database in place** is possible only with `--replace-live --confirm <database name>`, and drops each collection of the backup before restoring it. Collections that exist in the live database but not in the backup stay, and the comparison then reports them (exit code 2). Use it only when the live database is lost, and only after a drill with the same backup passed.

## Keys after a restore

Restore exit code 4, or a warning at API start-up, means stored secrets need a key that is not configured. Put the key that was current when the backup was made into `ENCRYPTION_PREVIOUS_KEYS` (the current one stays in `ENCRYPTION_KEY`), restart, and move the secrets to the current key with `npm run keys:rotate -- --apply` (see *Changing ENCRYPTION_KEY* in DEPLOYMENT.md). Until then, API keys and webhook restores whose secret needs the missing key answer 503, and people whose two-factor secret needs it cannot finish signing in. Nothing is lost while the key exists somewhere.

## Disaster-recovery drill

The drill proves, on a **test installation**, that a backup restores into an installation that works:

```bash
docker compose -f infrastructure/docker/docker-compose.prod.yml -f infrastructure/docker/docker-compose.test.yml \
  --profile ops run --rm ops scripts/ops/drill.js --db undo --out /backups/drill [--smoke-email you@example.com]
```

Elsewhere: `TEST_INSTALLATION=true MONGODB_URI=... BACKUP_ENCRYPTION_KEY=... ENCRYPTION_KEY=... JWT_SECRET=... npm run drill -- --out ./drill-results`.

1. Backup, repeated up to three times until no write happened during it, so the comparison is exact.
2. Restore into a scratch database `<db>_drill_<time>` on the same server and compare every collection with the manifest.
3. Decrypt every stored secret of the copy with this environment's keys (the check-only `keys:rotate`).
4. Start an API process on the copy and wait for `/health/ready`. With `--smoke-email` and `UNDO_PASSWORD`, run the smoke test against it: sign in, record a change, approve and apply a restore, read the history.
5. Remove the scratch database and the drill's backup files (keep them with `--keep`).

The source database is only read. The report (`drill-report.md` and `.json`) has each step's time and the time from the start of the restore to a ready API. Exit code 0 passed, 1 failed or refused.

It refuses to run unless `TEST_INSTALLATION=true` in its own environment **and** the database says so: the API and the worker record at start-up whether they run with `TEST_INSTALLATION=true` (collection `installationmarks`), and a database without that record counts as production. A drill against a production database needs `--production` instead, and is refused while either says it is a test installation. The API it starts on the copy runs without its job worker, email or archive folder, so jobs copied from the source (emails, webhook restores to customers' applications) never run from it. It writes a scratch database on the production server and uses its disk and CPU, so schedule it as its own decision.

Run a drill after every change to the stack, after a MongoDB upgrade, and at least every three months. The CI job *Production stack on official images* runs one on every push.

## Worker health

Each worker reports to the database every 30 seconds. The *System health* panel of **Platform administration** shows the workers that reported, and a warning when none has. In the Compose stack the worker's health check (`node apps/api/src/scripts/worker-health.js`) fails when the worker on that container has not reported for 90 seconds: its process is blocked, or it cannot reach the database. A single job that hangs does not stop the reports; overdue jobs show under **Jobs** in the admin console. A worker that stops cleanly removes its entry.
