# Deployment

The API is a Node.js process, the worker is the same code started with `worker.js`, and the web app is a folder of static files. The only required service is MongoDB as a **replica set** (Atlas, or one node as in the Compose file). In production the API refuses to start on a database without transactions, with a missing secret, with `ALLOW_PRIVATE_WEBHOOKS=true`, or with an `APP_URL` that is not HTTPS.

## One server with Docker Compose

1. Create `.env.production` in the project root:

   ```bash
   APP_URL=https://undo.example.com
   JWT_SECRET=            # openssl rand -base64 48
   ENCRYPTION_KEY=        # openssl rand -hex 32
   SMTP_URL=smtps://user:password@smtp.example.com:465
   EMAIL_FROM=UNDO <no-reply@example.com>
   ```

2. Start:

   ```bash
   docker compose -f infrastructure/docker/docker-compose.prod.yml --env-file .env.production up -d --build
   ```

3. The web container listens on `127.0.0.1:8080`. Put a reverse proxy with TLS in front of it (Caddy, nginx, Traefik or a load balancer) and forward `X-Forwarded-For` and `X-Forwarded-Proto`.

4. Register your own account in the web app, then make it an administrator:

   ```bash
   docker compose -f infrastructure/docker/docker-compose.prod.yml --env-file .env.production exec api node apps/api/src/scripts/create-admin.js you@example.com
   ```

   This also confirms the address, so it works before email is set up.

5. Check the whole installation. This creates a temporary project, records and restores a change, and deletes the project:

   ```bash
   npm ci
   UNDO_PASSWORD='your password' npm run smoke -- https://undo.example.com you@example.com
   ```

## Separate hosting

| Part | How |
| --- | --- |
| API | `npm ci --omit=dev`, then `node apps/api/src/server.js` with `NODE_ENV=production`. Health checks: `/health/live`, `/health/ready` |
| Worker | `node apps/api/src/worker.js`. Set `WORKER_INLINE=false` for the API. Several workers may run. Health check: `node apps/api/src/scripts/worker-health.js` (exit 0 while the worker on that host reports in) |
| Web | `npm run build`, then serve `apps/web/dist`. Unknown paths must return `index.html` |

Serve the web app and `/api` from the **same domain**. The refresh cookie is limited to it (`SameSite=Lax`). The web app expects the API under `/api/v1`.

## Before you go live

- [ ] TLS works. Cookies are marked `Secure` in production, so sign-in fails without HTTPS.
- [ ] `TRUST_PROXY_HOPS` equals the number of proxies in front of the API. If it is too high, callers can fake their address and avoid rate limits. If it is 0 behind a proxy, every caller shares the proxy's address; the API logs a warning once when it sees that.
- [ ] `RATE_LIMIT_STORE` is `mongo` (the default). The API logs a warning at start-up if it is `memory` in production.
- [ ] `ENCRYPTION_KEY` is stored in a secret manager **and backed up**, together with any key in `ENCRYPTION_PREVIOUS_KEYS`. Without them, stored API, webhook and two-factor secrets are unusable.
- [ ] A test email arrives. Without `SMTP_URL`, nobody can confirm an address or reset a password.
- [ ] MongoDB needs a password or is reachable only from the API.
- [ ] Backups run with a `BACKUP_ENCRYPTION_KEY` of their own, kept apart from the backups, and a restore was tested with a drill on a test installation. See [BACKUP-AND-RECOVERY.md](BACKUP-AND-RECOVERY.md).
- [ ] `TEST_INSTALLATION` is not set. It is only for test stacks (see [LOAD-TESTING.md](LOAD-TESTING.md)).
- [ ] A lawyer completed the privacy policy and the terms. The included texts are drafts.
- [ ] Prices and limits are right in **Platform administration → Plans**. No payment provider is connected.

- Retention archives (`ARCHIVE_DIR`) and backups keep history as it was recorded, private values included. See BACKUP-AND-RECOVERY.md.
- When upgrading, deploy the UNDO server before upgrading SDKs in customer applications (see the guide Restore handlers, Compatibility).

## Operation

**Indexes** are created when the API starts. For a large existing database run `npm run indexes -w @undo/api` before the release.

**Scaling.** The API keeps no state of its own: rate-limit counters are kept in MongoDB and shared by every instance (see "Rate limits" below). Jobs are claimed atomically, so instances and workers can be added freely.

**Rate limits.** Each limit counts requests in fixed windows (15 minutes for sign-in and account actions, 1 minute for the rest) in the `ratelimitcounters` collection. A counter holds only a keyed hash of the address, email or key it counts, never the value itself. MongoDB removes it one to two minutes after its window ends: it is marked to expire a minute after, and MongoDB's cleanup runs about once a minute. Every limit a request passes is one write to that collection: one for a dashboard request, two for a signed request (per key and per address), three for signing in and for asking for a password-reset email, three for the two-factor code step and for setting up two-factor authentication, and two for the other sign-in and account actions. Health checks are not counted.

- *When MongoDB cannot be reached for a count*, or does not answer within `RATE_LIMIT_STORE_TIMEOUT_MS` (1,500 ms by default), sign-in, registration, email links, password changes, account deletion and the contact form are refused with `503 RATE_LIMIT_UNAVAILABLE`, so they are never attempted without a limit. All other requests continue without a limit. Signatures, replay protection, scopes, sign-in checks, permissions and validation still apply to every request. Each process logs one warning per kind when counting starts to fail, and one line with the number of affected requests when it works again.
- *Fixed windows* allow up to twice a limit in a short time across the end of one window and the start of the next.
- *`RATE_LIMIT_STORE=memory`* counts in each process separately: with three instances a caller gets three times each limit, and a restart forgets every count. Use it only as an emergency fallback when MongoDB is not available for counting, and switch back. The API warns at start-up when it is used in production.
- *Changing `JWT_SECRET`* also changes the hash key, so all counts start again from zero. This is harmless.

**Plan limits** for detection rules and project members are checked in the same transaction that creates them, so simultaneous requests cannot go past them. This needs the replica set the API already requires in production; on a standalone development database, simultaneous requests can still go past a plan limit.

**Growth.** Events are the largest collection. Retention removes old ones every 6 hours, and `ARCHIVE_DIR` keeps compressed copies. All event indexes start with `project`, which is also the natural shard key.

**Monitoring.** `/health/ready` reports the database; nginx in the Compose stack passes `/health/` through, so an uptime check can use the public address. **Platform administration** shows failed and overdue jobs, and the job workers that have reported, each marked as down after 90 seconds without a report; the Compose worker's health check fails when its worker stops reporting. Logs are JSON lines without request bodies.

**Overload.** Each API process works on at most `MAX_INFLIGHT_REQUESTS` requests at once (256 by default). Past that, new requests are answered 503 `SERVER_BUSY` with `Retry-After: 1` before any work is done, and the process logs a warning at most every 10 seconds. SDKs retry them and the dashboard retries loading its pages; an action refused this way shows the message and can simply be repeated, since nothing was done. Without the limit an overloaded process keeps accepting work until it runs out of memory. Add API instances when this warning appears regularly. Capacity figures and how to measure them: [LOAD-TESTING.md](LOAD-TESTING.md).

**Backups and disaster recovery**: [BACKUP-AND-RECOVERY.md](BACKUP-AND-RECOVERY.md).

**Changing `JWT_SECRET`** invalidates access tokens. People stay signed in, because their browser gets a new one.

**Changing `ENCRYPTION_KEY`** does not interrupt anyone. Customers keep their keys and webhook secrets, and people keep their authenticator apps. Each stored secret records which key encrypted it.

1. Back up the database, and keep the old key.
2. Create a new key with `openssl rand -hex 32`.
3. Set `ENCRYPTION_KEY` to the new key and `ENCRYPTION_PREVIOUS_KEYS` to the old one. Restart **every** API and worker process. New secrets now use the new key; old ones are still read. A process still running with the old settings would keep creating secrets under the old key, so check that none is left.
4. Run `npm run keys:rotate` to see what is left, then `npm run keys:rotate -- --apply`. Both decrypt every stored secret. `--apply` re-encrypts in passes and ends with a verification of every secret plus a final count in the database; if new secrets under an older key appear while it runs, it makes another pass (at most 10). Ctrl+C stops it after the record in hand; it can be run again at any time. It prints counts and record ids, never a secret or a key.
5. Run `npm run keys:rotate` once more, just before removing the old key. Only when it ends with exit code 0 and reports that every secret uses the current key, remove the old key from `ENCRYPTION_PREVIOUS_KEYS` and restart every process.
6. Keep the old key in your secret manager, not in the configuration, for as long as you keep database backups made before step 4. A restored older backup needs it: add it back to `ENCRYPTION_PREVIOUS_KEYS` and run step 4 again.

Exit codes of `npm run keys:rotate`: 0 completed, 2 some secrets still use an older key, 1 some cannot be decrypted, the run was stopped or interrupted, the audit log could not be written (nothing was changed), or an option was wrong.

Every `--apply` run writes two entries to the audit log with the same run id: `encryption.rotation_started` before anything changes, and `encryption.rotation_finished` with the outcome (`completed`, `incomplete`, `failed`, `stopped` or `interrupted`). If the started entry cannot be stored, the command changes nothing. If the finished entry cannot be stored, the outcome is still printed and the exit code is unchanged. A started entry without a finished one is a run that was killed outright.

When the API or the worker starts, it warns if stored secrets need a key it does not have, or still use a previous key. That check is quick and decrypts nothing; only `npm run keys:rotate` finds damaged values.

If stored secrets need a key that is not configured, a key was removed too early: put it back in `ENCRYPTION_PREVIOUS_KEYS` and restart. Nothing is lost while the key exists. Meanwhile, signed requests with those API keys are answered with 503, people whose two-factor secret is affected cannot finish signing in (503 `SECRET_UNAVAILABLE`, never a sign-in without the code), and webhook restores are retried for about four minutes, then fail with `WEBHOOK_SECRET_UNAVAILABLE`; nothing is sent to the customer, so request the restore again once the key is back.

**Two-factor authentication.** Codes tried per person are counted in the same shared counters: `RATE_LIMIT_TWO_FACTOR_PER_15_MIN` (10 by default) over all sign-ins and setups. When they cannot be counted, the code step answers 503 and nobody signs in without a code. Secrets are listed with the other stored secrets, so `npm run keys:rotate` covers them. Recovery codes are stored only as hashes, are not encrypted, and are not touched by `keys:rotate`: changing or losing `ENCRYPTION_KEY` never affects them.

**A new code before approving (step-up).** A project can ask approvers for a new authenticator code (see *Project creation* in the guides). `STEP_UP_MINUTES` (5 by default, 1 to 30) sets how long a code counts in the session where it was entered. Each check uses up the code and counts towards `RATE_LIMIT_TWO_FACTOR_PER_15_MIN`. The time is stored on the session only, so ending a session, changing the password or turning two-factor authentication off ends it. Going back to a version without this setting ignores it: approvals then need no code, until the newer version is deployed again.

**Resetting someone's two-factor authentication.** When a person has lost both their authenticator app and their recovery codes, a platform administrator can reset it under **Users** in the admin console. That needs the administrator's password and, if they use two-factor authentication, their own authenticator code (never a recovery code). An administrator cannot reset their own there.

On the server, which also covers the last administrator and an administrator's own account:

```
npm run admin:reset-2fa -- person@example.com          # shows what would happen, changes nothing
npm run admin:reset-2fa -- person@example.com --yes    # resets
```

Without `--yes` it prints the database (host and name only), the account (email masked, id, role, status), whether two-factor authentication is on and since when, and how many sessions would end. Nothing changes. With `--yes` it does the same reset as the admin console, in one transaction: the authenticator app and all recovery codes are removed, waiting sign-ins are cancelled, every session of the person ends, and an `admin.2fa_reset` entry is written to the audit log with the actor `command line`. The person is then told by email, if email is configured. An account marked as using two-factor authentication whose record is missing (signing in is refused with 503 `TWO_FACTOR_UNAVAILABLE`) is repaired the same way. It never prints a password, a secret or a code.

Exit codes of `npm run admin:reset-2fa`:

| Code | Meaning |
| --- | --- |
| 0 | The reset was done, or two-factor authentication is already off for that account (it prints "Nothing to do"; `--yes` changes nothing either) |
| 2 | Dry run: run without `--yes`, nothing was changed |
| 1 | Wrong usage, no account with that email, the database cannot be reached (Node prints an error trace, without the connection's credentials), or the reset failed (nothing was changed) |

A script that must know whether a reset happened should read the output, not only the exit code: 0 also means "already off".

**Going back to a version without recovery codes** (Phase 1, step C1). Authenticator apps keep working, and sessions started with a recovery code stay valid. Recovery codes stay in the database but are not accepted, so someone who has lost their phone needs an administrator. Such a version has no reset in the admin console and no `admin:reset-2fa`: turning someone's two-factor authentication off then means removing their record in `twofactors` and the `twoFactorEnabledAt` field of their user by hand.

**Going back to a version without two-factor authentication** (before Phase 1, step C). Such a version ignores it: people who turned it on sign in with their password alone. Their settings stay in the database and apply again after an upgrade. Keep the previous encryption keys while running such a version, because its `keys:rotate` does not rotate two-factor secrets.

**Going back to a version from before 19 December 2026.** That version reads only the older format, with one key. First set `ENCRYPTION_KEY` to the key the old version will use, keep any other key in `ENCRYPTION_PREVIOUS_KEYS`, and run `npm run keys:rotate -- --apply --to-legacy`. Then deploy the older version.

## Connecting payments

Billing has no provider. To add one: create the checkout in `POST /billing/plan` (`apps/api/src/routes/account.routes.js`), change the subscription only after a **verified webhook** from the provider, and store the provider's ID in `Subscription.providerRef`. Limits are already enforced from the plan.
