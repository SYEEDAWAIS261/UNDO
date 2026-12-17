# SDK installation

The SDK needs Node.js 18 or newer. It works with `require` and with `import`.

## From this repository

The package is not published to the npm registry yet. Build the packages and install them in your application:

```bash
# In the UNDO folder
npm run pack:sdk

# In your application
npm install /path/to/UNDO/dist/sdk/*.tgz
```

After you publish the three packages to a registry you control, the usual command works:

```bash
npm install @undo/sdk
```

## Create a client

```js
const { Undo } = require('@undo/sdk');

const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  baseUrl: process.env.UNDO_API_URL,
});

await undo.ping(); // throws if the keys or the URL are wrong
```

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `http://localhost:4000/api/v1` | Address of the UNDO API |
| `timeoutMs` | `5000` | Time limit for each attempt |
| `maxRetries` | `3` | Retries after network errors, rate limits and server errors |
| `failMode` | `'closed'` | What a capture does when UNDO cannot be reached. See [error handling](/docs/error-handling) |
| `excludeFields` | `[]` | Fields removed before anything leaves your server |
| `webhookSecret` | none | Needed only to receive webhooks |
| `ledger` | in memory | Remembers finished restores. Use `createMongoLedger` in production |
| `onCaptureError` | none | Called with `(error, event)` when `failMode: 'open'` loses a change |
| `logger` | `console` | Any object with `debug`, `warn` and `error` |
