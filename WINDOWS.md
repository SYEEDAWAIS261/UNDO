# Installing and checking UNDO on Windows 11

Use **Command Prompt** for every command (Start, type `cmd`, Enter). PowerShell often blocks `npm` with "running scripts is disabled on this system". Command Prompt does not have that problem.

## 1. What you need

| Program | Version | Check |
| --- | --- | --- |
| Windows 11, 64-bit | 23H2 (build 22631) or newer, 8 GB RAM, virtualization turned on | `winver` |
| WSL | 2.1.5 or newer | `wsl --version` |
| Docker Desktop | Current, in Linux container mode (the default) | `docker --version` and `docker compose version` |
| Node.js | 22.12 or newer, or 24 or 26 | `node -v` |
| npm | 10 or newer, comes with Node.js | `npm -v` |
| MongoDB Compass | Current | Only for looking at the data |

To install what is missing:

```bat
wsl --install --no-distribution
winget install --id Docker.DockerDesktop -e
winget install --id OpenJS.NodeJS.LTS -e
```

Run the first line in a Command Prompt opened with "Run as administrator", then restart Windows. Get Compass from https://www.mongodb.com/try/download/compass. Afterwards close and reopen Command Prompt.

Start **Docker Desktop** and wait until it says that the engine is running. Then:

```bat
docker info --format "{{.OSType}}"
```

This must print `linux`.

## 2. Check that the ports are free

```bat
netstat -ano | findstr /R /C:":27017 .*LISTENING" /C:":4000 .*LISTENING" /C:":4100 .*LISTENING" /C:":5173 .*LISTENING"
```

No output is what you want. If **27017** is in use, MongoDB is probably installed as a Windows service. Stop it from a Command Prompt opened as administrator with `net stop MongoDB`. Otherwise UNDO and Compass would talk to the wrong database.

## 3. Unpack and install

A short path outside OneDrive avoids locked files and very long paths.

```bat
mkdir C:\dev
tar -xf "%USERPROFILE%\Downloads\UNDO.zip" -C C:\dev
cd /d C:\dev\UNDO
npm ci
npm run setup
```

## 4. Start MongoDB and the example data

```bat
npm run db:up
docker compose ps
```

Repeat the second line until the status says `(healthy)`, usually within 20 seconds. Then:

```bat
npm run seed
```

## 5. Start the API, the web app and the demo store

```bat
npm run dev
```

Leave this window open. These three lines must appear:

```text
[web]   Local:   http://localhost:5173/
[api]   UNDO API is listening on http://localhost:4000
[store] Demo store is running on http://localhost:4100
```

If Windows Firewall asks about Node.js, you can cancel: everything stays on your computer.

In a **second** Command Prompt:

```bat
cd /d C:\dev\UNDO
curl http://localhost:4000/health/ready
curl http://localhost:4100/api/status
```

Expected are `{"status":"ok","database":true}` and an answer that contains `"connected":true`.

## 6. Run the whole check

In the second window:

```bat
npm run verify
```

It registers and signs in a user, changes a price through the demo store, restores it, causes two conflicts, deletes and recovers a product, runs a faulty import over all products, and restores them. After each step it reads MongoDB itself and compares. The last line must say `0 failed`. All requests, answers and documents are in `verification-output.txt`. The records stay in the database for the next part.

## 7. Do it by hand

| Step | What to do | What to see |
| --- | --- | --- |
| Register | http://localhost:5173, **Start Building Free**. Open http://localhost:5173/dev/outbox for the confirmation link | You can sign in with the new account |
| Sign in as demo | `demo@undo.test` / `Undo-demo-2026`. The demo store belongs to this account | The dashboard shows the project *Demo store* |
| Change a price | http://localhost:4100: set a price, save | **Activity** shows the change with the old and the new price |
| Restore | Open the change, **Restore previous values**, keep only `price`, approve | Refresh the store: only the price went back |
| Conflict | Change a price, request a restore, and before approving it change the price in Compass | Status *Conflict*. Your value stays |
| Deleted record | Delete a product in the store, restore it from **Activity** | It has the same `_id` |
| Bulk | In the store, **Run a faulty price import**. Then open **Incidents** | One incident. Restore all together |

The example data includes one restore that still waits for approval. A record can have only one open restore, so approve or cancel that one first, or its product is skipped in the bulk restore.

## 8. Look at the results in MongoDB Compass

**New connection**, and paste:

```text
mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true
```

Two databases matter: `undo_demo_store` is the customer's own data, `undo` is UNDO's history. Put these in the **Filter** field, and replace the identifier with the one from `npm run verify` or from the store:

| Question | Collection | Filter | Look at |
| --- | --- | --- | --- |
| What does the product hold now? | `undo_demo_store.products` | `{ _id: ObjectId("PRODUCT_ID") }` | `price`, `stock` |
| Which events does it have? | `undo.events` | `{ resourceId: "PRODUCT_ID" }`, sort `{ version: 1 }` | `operation`, `version`, `changedFields`, `actor` |
| Which were made by a restore? | `undo.events` | `{ resourceId: "PRODUCT_ID", operation: "RESTORE" }` | `recoveryId` |
| How did each restore end? | `undo.recoveryrequests` | `{ resourceId: "PRODUCT_ID" }` | `status`, `error`, `timeline`, `resultEventId` |
| All conflicts | `undo.recoveryrequests` | `{ status: "CONFLICT" }` | `error.message` |
| The bulk incident | `undo.incidents` | `{ title: "Bulk price change" }`, sort `{ createdAt: -1 }` | `affectedCount`, `status` |
| Anything not delivered yet? | `undo_demo_store.undo_outbox` | `{ status: { $ne: "sent" } }` | Should be empty |

`resourceId` is text, not an ObjectId.

### Old and new values

In `undo.events`, the values are in `payload.data`, which Compass shows as binary. That is on purpose: customer data with a field name such as `$set` then has no effect in UNDO's own database. To read it, click **Open MongoDB shell** in Compass and paste this with your product's identifier:

```js
use undo
db.events.find({ resourceId: "PRODUCT_ID" }).sort({ version: 1 }).forEach((e) => print(e.version, e.operation, e.payload.encoding === "json" ? e.payload.data.toString("utf8") : "(compressed, open it in UNDO)"))
```

### Prove that an old event does not change

Run this in the same shell before and after a restore. The text must stay exactly the same.

```js
EJSON.stringify(db.events.findOne({ resourceId: "PRODUCT_ID", version: 2 }))
```

### Cause a conflict yourself

Request a restore of `price` in UNDO but do not approve it. In Compass, edit the product's `price` in `undo_demo_store.products` and press **Update**. Now approve. The restore ends as *Conflict*, and your value is still there.

## 9. Stop, continue, start over

| | Command |
| --- | --- |
| Stop | Ctrl+C in the first window, then `npm run db:down`. The data stays |
| Continue later | Start Docker Desktop, `npm run db:up`, `npm run dev` |
| Renew the example data | `npm run seed`, then restart `npm run dev` |
| Delete everything | `docker compose down -v`, then start again at part 4 |

## If something does not work

| Message | Cause | What to do |
| --- | --- | --- |
| `npm.ps1 cannot be loaded` | PowerShell blocks scripts | Use Command Prompt |
| `error during connect`, `dockerDesktopLinuxEngine` | Docker Desktop is not running | Start it and wait |
| `Could not connect to MongoDB` | The container is not ready | `npm run db:up`, wait for `(healthy)`, then restart `npm run dev` |
| `port is already allocated`, or `bind` with 27017 | Another MongoDB is running | See part 2 |
| `EADDRINUSE` with 4000 or 4100 | An earlier start is still running | `netstat -ano \| findstr :4000`, then `taskkill /PID number /F` |
| `EPERM` or `EBUSY` during `npm ci` | A scanner or OneDrive holds a file | Close editors, use `C:\dev`, try again |
| Store says credentials are missing | The seed ran after the store started | Restart `npm run dev` |

## Running the test suites

```bat
npm run test:sdk
npm run test:api
npx playwright install chromium
npm run test:e2e
```

MongoDB has to be running for the last two suites. They use their own databases.
