# Engineering audit, 17 December 2026

The existing code was tested, corrected and tested again. Every defect below has a regression test unless the table says otherwise.

## Tests

Final run on Node 22, after the hands-on verification, from a freshly unpacked ZIP in a folder with a space in its name, after `npm ci`, `npm run setup` and `npm run seed`:

| Suite | Result |
| --- | --- |
| `npm run lint`, `npm run build` | No errors |
| `npm run test:sdk` | 126 passed, 0 failed |
| `npm run test:api` (real MongoDB 7, with `TEST_STANDALONE_URI`) | 195 passed, 0 failed |
| `npm run test:e2e` (real Chrome) | 25 passed, 0 failed |
| `npm audit --omit=dev` | 0 vulnerabilities |
| `npm run verify`, twice in a row | 32 checks passed, 0 failed, both times |
| Node 24.24 and 26.15: install, build, SDK, API and `npm run verify` | All passed. The browser suite ran on Node 22 only |

Without `TEST_STANDALONE_URI`, one API test is skipped, because it needs a MongoDB that is not a replica set.

Run separately during the audit:

| Check | Result |
| --- | --- |
| Audit tests against the code as it was before | 23 failed, 14 passed. These are defects 1 to 23 |
| Random histories, 500 runs (`FUZZ_RUNS=500`) | Passed on the final code |
| Production Compose stack: both images built and started, then `npm run smoke` | Passed, on **stand-in base images**, see below |
| API container replaced and given another address | nginx finds it |
| Worker killed, then restarted | A mass deletion made meanwhile was detected 1 second after the restart |
| Database container restarted | API answers again after 5 seconds, history intact |
| Development Compose file | Starts; the API connects (port changed for the test) |
| SDK packed, installed in a separate app on Node 18 with Mongoose 8 | Price restored, stock untouched |

## Defects fixed

### History and recovery

| # | Defect | Severity |
| --- | --- | --- |
| 1 | A change confirmed late moved the known value back over a newer one | Critical |
| 2 | The same for changes that overlap only in some fields | Critical |
| 3 | A change confirmed late brought a deleted record back in history | High |
| 4 | Older versions were rebuilt wrongly after a late confirmation | High |
| 5 | A change made while a restore was finishing was hidden | High |
| 6 | A restore was reported as failed when only the `afterRestore` step failed | High |
| 7 | The same when the application could not save its ledger | High |
| 8 | One result that could not be delivered stopped the remaining restores | High |
| 9 | Fields that were excluded later could still be restored | High |
| 10 | One invalid item blocked the outbox for good | Critical |
| 11 | After an outage, the outbox sent changes in the wrong order | High |
| 12 | Unconfirmed, failed and cancelled changes were counted in dashboard and analytics | Medium |
| 13 | A signed but empty webhook answer left a restore hanging | Medium |
| 14 | A worker crash during delivery left a restore stuck | High |
| 15 | Approval and delivery job were not saved together | High |
| 16 | A job that crashes its worker was repeated without end | High |
| 17 | A mass change during a worker outage was never detected | High |
| 24 | Values set by a `pre('save')` hook were missing from history | High |
| 25 | A deleted record came back without fields that only the delete event had shown. **An earlier fix in this audit caused this** | Critical |
| 26 | A save started before a restore could write into the restored list | Medium |
| 27 | The tracker silently ignored operators such as `$inc`, so the write was lost. It now throws | High |

### Security

| # | Defect | Severity |
| --- | --- | --- |
| 18 | An API key could approve a restore that a person had requested | High |
| 19 | A suspended project could still approve restores | Medium |
| 20 | Webhooks could reach private networks through tunnelled IPv6 addresses | High |
| 21 | An old password reset link still worked after the password changed | High |
| 22 | Personal data stayed in logs, emails and notifications after an account was deleted | High |
| 23 | Simultaneous requests could pass the project limit of a plan | Low |
| 28 | Production started with `ALLOW_PRIVATE_WEBHOOKS=true`, which `.env.example` contains | High |

### Web app, operation and documents

| # | Defect |
| --- | --- |
| 29 | Switches jumped back until the server answered |
| 30 | Deleting a project or account caused requests for data that was gone |
| 31 | Filter menus had no name for screen readers |
| 32 | The history query sorted in memory because its index was incomplete |
| 33 | Production accepted a database without transactions, where several guarantees do not hold |
| 34 | Production accepted an address without HTTPS, where nobody stays signed in |
| 35 | nginx kept the old address of a replaced API container. Checked by hand, no automated test |
| 36 | Without email, the first administrator could not confirm an address. Exercised on the container stack, no automated test |
| 37 | Pricing page and guides said that outbox changes are rejected when a plan is used up. They wait and are sent later. The behaviour is tested, the text is not |

### Found in the hands-on verification

| # | Defect | Root cause |
| --- | --- | --- |
| 38 | A second mass change soon after an incident was closed opened no incident and sent no notice (high) | Detection extended the latest incident of the rule whatever its status was |
| 39 | A recreated document had no `__v` (low) | Mongoose adds it in `save()`, which a restore does not use. An audit test had ignored the difference |
| 40 | The SDK and API tests could not start on Windows, or in a folder with a space. Packing the SDK failed on Windows for such a folder, and the browser tests left their servers running there | URL paths were used as file paths, and POSIX-only process handling |
| 41 | Without MongoDB, `npm run seed` and the demo store printed a driver dump | The connection error was not handled |

Defects 38 and 39 have regression tests. The paths in 40 were confirmed by a run in a folder with a space; the process handling was not run on Windows.

## Not finished or not tested

- **Windows:** nothing was run on Windows itself. `WINDOWS.md` was checked against the code and the same commands on Linux.

- **Payments:** no provider is connected. Nothing is charged.
- **Email:** delivery, retry and status are tested against a local SMTP server, not with a real provider.
- **Official Docker images:** the image registry could not be reached. The stack ran on locally made images with the same names, with Node 22, nginx 1.31 and MongoDB 7.0.50. Run it once with the real ones, then `npm run smoke`.
- **TechnoZ:** its source code has not been seen. The adapter is tested with a model shop, not with TechnoZ.
- **SDK:** not published to npm. `npm run pack:sdk` creates installable files. *Prepared on 22 December 2026 by Phase 1, step F: `npm run release:sdk -- --name <name>` builds one checked package (version 1.0.0-rc.1), installed and run from an empty project on Node 22 and 24 here; 18, 20 and 26 only in CI. Not published: the npm scope `@undo` belongs to another account, so the name is still open. See `packages/sdk-node/RELEASE.md`.*
- **Load:** no load test was made. *Partly resolved on 22 December 2026 by Phase 1, step E2: a load framework checks loss, duplicates, order and state exactly. On a 2-CPU workspace shared by the API, MongoDB and the generator, about 65 to 78 events per second; nothing lost or doubled with lost answers and overload. The target of 200 events per second on a 2-CPU API instance has not been measured on separate machines. See `infrastructure/deployment/LOAD-TESTING.md`.*
- **Backups:** *added on 22 December 2026 by Phase 1, step E1: encrypted backups, verified restores and a recovery drill (`infrastructure/deployment/BACKUP-AND-RECOVERY.md`). Tested here with stand-in tools, because MongoDB Database Tools could not be downloaded; the real tools and the official images run only in the CI job "Production stack on official images", which has not run yet.*
- **API keys** could do everything their project allows. *Resolved on 20 December 2026 by Phase 1, step B: each key now has scopes; keys made before keep full access. See "Permissions" in the API credentials guide.*
- **Rate limits** are counted per API process. *Resolved on 21 December 2026 by Phase 1, step D: counters are shared in MongoDB; sign-in and account actions are refused with 503 when they cannot be counted. See "Rate limits" in the deployment guide.*
- **Private fields** are recognized by name, not by content.
- **Plan limits** for members and detection rules could in theory be passed by simultaneous requests. *Resolved on 21 December 2026 by Phase 1, step D: they are checked in the transaction that creates them. On a standalone development database, which production refuses, the race remains.*
- **`ENCRYPTION_KEY`** cannot be changed without customers creating new keys. *Resolved on 19 December 2026 by Phase 1, step A: see "Changing `ENCRYPTION_KEY`" in the deployment guide.*
- **Restores** do not bring back files or sent emails, and do not recalculate fields that depend on others.
- **Privacy policy and terms** are drafts for a lawyer.
- `npm audit` without `--omit=dev` shows two critical advisories. They are in Mongoose 6 to 8, which are installed only to test the adapter. Nothing that runs in production uses them.
