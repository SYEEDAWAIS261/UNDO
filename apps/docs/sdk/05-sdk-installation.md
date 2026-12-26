# SDK installation

The SDK needs Node.js 18 or newer. It works with `require` and with `import`.

## From this repository

The SDK is not on the npm registry yet. Build the release package, one file with no dependencies, and install it in your application:

```bash
# In the UNDO folder: the name is the one your code imports
npm run release:sdk -- --name @undo/sdk

# In your application
npm install /path/to/UNDO/dist/sdk-release/undo-sdk-1.0.0-rc.2.tgz
```

The build checks the package before it writes it: only the SDK's own files, no secrets, no dependencies, no install scripts, and both `require` and `import` load it. Keep the `.tgz` file with your application (for example in `vendor/`) so every install uses the same one.

Once the SDK is published, it is installed with `npm install` and its package name. The release notes give the name and the version.

## require and import

```js
const { Undo } = require('@undo/sdk');
```

```js
import { Undo } from '@undo/sdk';
```

Both give the same objects. `version` holds the SDK's version, and every request carries it in the `User-Agent` header (`undo-sdk-node/1.0.0-rc.2 node/22.12.0`), which helps when you contact support.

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
