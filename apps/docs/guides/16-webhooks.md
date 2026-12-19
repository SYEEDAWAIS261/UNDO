# Webhook configuration

Choose webhook delivery when your application can be reached from the internet. Otherwise use the [SDK worker](/docs/restore-handlers).

1. In the project settings, set **Restore delivery** to **Webhook**.
2. On the **Integrations** tab, enter the URL. Copy the signing secret, which is shown once.
3. Add the route to your application and press **Send test**.

```js
const express = require('express');
const { Undo, createMongoLedger } = require('@undo/sdk');

const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  webhookSecret: process.env.UNDO_WEBHOOK_SECRET,
  baseUrl: process.env.UNDO_API_URL,
  ledger: createMongoLedger(mongoose.connection),
});

const app = express();
// This route needs the raw body, so it comes before express.json().
app.post('/undo/webhook', express.raw({ type: 'application/json' }), undo.webhookHandler());
app.use(express.json());
```

`webhookHandler()` checks the signature, runs your restore handler and signs the answer.

## Without the SDK

UNDO sends a `POST` with these headers:

| Header | Content |
| --- | --- |
| `X-Undo-Delivery` | ID of this delivery |
| `X-Undo-Timestamp` | Unix time in seconds |
| `X-Undo-Signature` | `v1=` and the HMAC-SHA256 in hexadecimal |

The signed text has four lines, joined with a line feed. `sha256` is in hexadecimal:

```text
undo-webhook-v1
{delivery id}
{timestamp}
{sha256 of the raw body}
```

```json
{
  "type": "restore.requested",
  "deliveryId": "dlv_...",
  "projectId": "project_...",
  "createdAt": "2026-01-15T09:30:00.000Z",
  "restore": {
    "recoveryId": "rec_...",
    "resource": "product",
    "resourceId": "p-1",
    "mode": "fields",
    "changes": [
      { "field": "price", "action": "set", "value": 85000, "expected": { "exists": true, "value": 58000 } }
    ]
  }
}
```

For a deleted record, `mode` is `recreate`, and `record` holds its contents. For `type: "ping"`, answer `{"status":"ok"}`.

Answer with HTTP 200 and a [result](/docs/restore-handlers). Sign it with the same secret and send the same three headers. The signed text is the same, except that the first line is `undo-webhook-response-v1`. Refuse requests whose timestamp is more than 5 minutes off, and use `recoveryId` to avoid applying a restore twice.

## Retries

UNDO waits 10 seconds. After a network error, a timeout, or HTTP 408, 429 or 5xx it tries again, up to 8 attempts over about 4 minutes. Other answers are final. If every attempt fails, UNDO cannot know whether your application wrote the value, so the restore says that you should check the record.

The URL must use https and a public address. Redirects are not followed.
