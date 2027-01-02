# UNDO

**Never lose your work again.** UNDO adds change history and field-level recovery to applications through an SDK and a signed API.

- Records who changed what, with the values before and after
- Restores one field, several fields, a whole record or a deleted record
- Never overwrites newer work: conflicts stop the restore
- Opens an incident when activity passes a threshold you set
- Never connects to your database. Your own backend applies approved restores

## Run it locally

**On Windows 11, follow [WINDOWS.md](WINDOWS.md).** It covers requirements, every command, the hands-on check and MongoDB Compass.

You need Node.js 22.12 or newer and Docker (or your own MongoDB 7 replica set).

```bash
npm ci               # 1. dependencies
npm run setup        # 2. creates .env with random secrets
npm run db:up        # 3. starts MongoDB; wait until "docker compose ps" says healthy
npm run seed         # 4. demo account, example history and keys for the demo store
npm run dev          # 5. API, web app and demo store
```

| | Address | Sign in |
| --- | --- | --- |
| Web app | http://localhost:5173 | `demo@undo.test` / `Undo-demo-2026` |
| Platform administration | http://localhost:5173/admin | `admin@undo.test` / `Undo-admin-2026` |
| Demo store | http://localhost:4100 | none |
| API reference | http://localhost:4000/api/docs | |
| Unsent emails | http://localhost:5173/dev/outbox | |

No paid service is needed. Without SMTP, emails are kept in the outbox and marked as not sent.

**Without Docker:** start `mongod --replSet rs0`, run `rs.initiate()` once in `mongosh`, and set `MONGODB_URI` in `.env`.

### See the full cycle in two minutes

1. In the demo store, change a price and save it.
2. In UNDO, open **Activity**, choose the change and press **Restore previous values**.
3. Select `price` and approve. Refresh the store: only the price went back.
4. Press **Run a faulty price import** in the store. UNDO opens an incident. Restore all prices together.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Everything, with reload. Single parts: `dev:api`, `dev:web`, `dev:store` |
| `npm run seed` | Creates or replaces the demo data. Refuses to run in production |
| `npm run lint` | ESLint |
| `npm run test:sdk` | SDK unit tests and documentation checks. No database needed |
| `npm run test:api` | API tests against a real MongoDB |
| `npm run test:e2e` | Browser tests with the API, web app and store on their own ports and databases |
| `npm run build` | Production build of the web app in `apps/web/dist` |
| `npm start` | Runs the API |
| `npm run release:sdk -- --name @undo/sdk` | Builds and checks the SDK release: one package with no dependencies, in `dist/sdk-release`. Nothing is published |
| `npm run pack:sdk` | Packs the three SDK workspace packages separately into `dist/sdk` (earlier format) |
| `npm run verify` | Runs the whole lifecycle on the running development installation and compares it with MongoDB |
| `npm run smoke -- https://your-address you@example.com` | Checks a running installation from outside. Needs `UNDO_PASSWORD` |
| `npm run openapi` | Writes `apps/docs/api/openapi.json` |
| `npm run admin:create -- you@example.com` | Makes an account a platform administrator |
| `npm run admin:reset-2fa -- person@example.com [--yes]` | Turns off two-factor authentication for someone who lost their app and recovery codes ([details](infrastructure/deployment/DEPLOYMENT.md)) |

The e2e tests need a browser: run `npx playwright install chromium`, or set `CHROME_PATH` to an installed Chrome.

## Structure

```
apps/
  api/src/
    config/       environment, database, logging
    models/       Mongoose schemas and indexes
    routes/       endpoints: access, validation and documentation in one declaration
    middleware/   authentication, validation, rate limits, errors
    services/     business logic
    jobs/         durable queue, worker and job handlers
    openapi/      OpenAPI document built from the routes
    scripts/      seed, indexes, administrator
  web/src/        React app: public site, dashboard, administration
  docs/           22 guides, shown in the web app under /docs
packages/
  shared/             signatures, comparison, private-field removal
  integration-core/   restore handlers, Mongoose adapter, transactional outbox
  sdk-node/           @undo/sdk
examples/
  demo-store/         shop with its own database, using only the public SDK
  adapter-template/   starting point and checklist for an existing app such as TechnoZ
infrastructure/       Docker files and deployment guide
tests/                sdk, api and e2e
AUDIT.md              engineering audit: test results, defects fixed, open points
```

Routes declare their access level, input schema and description as data (`utils/route.js`). The same declaration mounts the endpoint, validates it and documents it, so there is no separate controller layer.

## Design decisions

**The customer writes, UNDO instructs.** A restore carries the new value and the value that must be there. The Mongoose adapter repeats the expected values in the update filter, so a concurrent write wins and the restore reports a conflict.

**Pending until confirmed.** UNDO accepting a change does not prove that the customer's write succeeded. The outbox saves the write and its history entry in one transaction. If the customer's database has no transactions, events are confirmed after the write, and `reconcile()` settles what a crash left behind.

**One current state, many small events.** Each record has one stored state. Events hold only differences. Older versions are rebuilt by undoing events backwards.

**Customer data is inert.** Payloads are stored as encoded JSON, so field names such as `$set` have no effect, and large ones are compressed.

**Jobs in MongoDB.** Webhooks, emails, detection and clean-up need durability more than throughput. The queue is one file (`jobs/queue.js`) and can be replaced by BullMQ.

**Rules, not AI.** Detection counts records in a time window. It can explain every incident, and it never changes data.

**Protocol v2 data lives apart from v1 history.** Connector installations, their resources and grants have collections of their own, and protocol v2 capture (M2) will store its events, record trackers and stream trackers in new v2 collections too. No instance field is added to the v1 `Event` or `ResourceState` collections and no v1 history query changes: every v1 read sees exactly what it saw before protocol v2, and the legacy instance `cin_legacy` is simply everything in the v1 collections. Views that show both read both (docs/protocol/v2/06 section 3).

## Known limits

- Payments are not connected. Plans can be switched only in development mode, and nothing is charged.
- The SDK is not published to npm. Check that you can use the `@undo` scope, or rename the packages.
- Email delivery is tested against a local SMTP server, not with a real provider.
- Rate limits are counted per API process.
- Lowering a plan keeps projects, members and settings that the lower plan would not allow. Only new ones are refused.
- Private fields are recognized by name, not by content.
- Restoring does not bring back files, sent emails or other effects outside the database.
- The privacy policy and terms are drafts for a lawyer to complete.

## Connecting an existing application

Read `examples/adapter-template/INTEGRATION.md`, then work through `CHECKLIST.md` next to it. For deployment, read `infrastructure/deployment/DEPLOYMENT.md`.
