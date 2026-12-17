# Getting started

UNDO keeps a history of the changes your application makes and can put single values back. This guide takes you from nothing to a first restore.

## Try it with the demo store

The repository includes a small shop that is already connected.

```bash
npm install
npm run db:up      # starts MongoDB as a replica set (Docker)
npm run seed       # demo account, example history, keys for the demo store
npm run dev        # API :4000, web app :5173, demo store :4100
```

1. Sign in at `http://localhost:5173` with `demo@undo.test` and `Undo-demo-2026`.
2. Open the demo store at `http://localhost:4100`, change a price and save it.
3. In UNDO, open **Activity**, choose the change, then **Restore previous values**.
4. Select `price` and approve. Refresh the store: the old price is back and nothing else changed.

## Connect your own application

1. [Create an account](/docs/account-creation) and [a project](/docs/project-creation).
2. Put the [keys](/docs/api-credentials) in your backend's environment.
3. [Install the SDK](/docs/sdk-installation) and [record changes](/docs/nodejs-integration).
4. Register a [restore handler](/docs/restore-handlers).

## Words used in these guides

| Word | Meaning |
| --- | --- |
| Resource | A type of record, such as `product` |
| Event | One recorded change of one record |
| Version | A number that each committed event gives its record: 1, 2, 3 |
| Restore | A request to write old values back, carried out by your application |
| Handler | Your code that applies a restore to one resource |

> UNDO is not a backup. It restores what your application reported, within the retention period. Keep your database backups.
