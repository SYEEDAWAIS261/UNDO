# Security best practices

## Your side

- Turn on two-factor authentication under **Account security**, especially for project owners.
- For production projects, turn on **Ask for a new authenticator code before a person approves a restore** in the project settings. A stolen session alone then cannot approve a restore.
- Keep the secret key and the webhook secret in environment variables or a secret manager, on servers only.
- Use a different project and key for each environment.
- Rotate keys when someone with access leaves.
- Give each key only the permissions it needs. An application backend needs only **Record changes** and **Apply restores**; a key that cannot read history exposes nothing recorded if it leaks.
- Exclude personal data you do not need to restore.
- Use `protectedFields` for values a restore must never change.
- Leave **Let API keys approve** off unless you need it. It only covers restores that an API key requested, never those a person requested.
- Keep database backups. UNDO does not replace them.

## How requests are signed

The SDK does this for you. From another language, send these headers:

| Header | Content |
| --- | --- |
| `X-Undo-Key` | Public key |
| `X-Undo-Timestamp` | Unix time in seconds, at most 5 minutes off |
| `X-Undo-Nonce` | 16 to 64 random letters, digits, `-` or `_`. Use each one once |
| `X-Undo-Signature` | `v1=` and the HMAC-SHA256 with your secret key, in hexadecimal |

The signed text has six lines, joined with a line feed:

```text
undo-request-v1
{METHOD}
{path with query, for example /api/v1/events?limit=5}
{timestamp}
{nonce}
{sha256 of the body in hexadecimal, or of nothing}
```

```js
const crypto = require('node:crypto');

async function call(method, path, payload) {
  const body = payload ? JSON.stringify(payload) : '';
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(16).toString('hex');
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const text = ['undo-request-v1', method, path, timestamp, nonce, hash].join('\n');
  const signature = `v1=${crypto.createHmac('sha256', process.env.UNDO_SECRET_KEY).update(text).digest('hex')}`;
  const response = await fetch(`https://undo.example.com${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-undo-key': process.env.UNDO_PUBLIC_KEY,
      'x-undo-timestamp': String(timestamp),
      'x-undo-nonce': nonce,
      'x-undo-signature': signature,
    },
    ...(body ? { body } : {}),
  });
  return response.json();
}
```

## What hiding does not do

Excluded and private fields are hidden in every history view and never restored, even after you remove them from the settings. That is not erasure:

- Events stored before a field was excluded still contain its values. So do retention archives (`ARCHIVE_DIR`) and database backups.
- Emails already sent cannot be taken back. Notifications and emails never contain record labels for this reason.
- Anyone with direct access to the database, an archive or a backup can read those values. Protect them like the history itself.
- Error texts that older versions stored (job errors, restore errors and timeline notes, failed email attempts) stay in the database until they expire or are removed. UNDO no longer shows them: it shows a code and a fixed sentence instead. Current versions store and log only codes, error classes and fixed sentences.

Removing values from stored history, archives and backups ("secure erasure") is not available. It would need its own design, because history is never edited.

## UNDO's side

- The project is taken from the key. A project ID sent by the caller never gives access.
- Secret keys are encrypted with AES-256-GCM and shown once. They are not hashed, because checking an HMAC needs the original.
- Passwords are hashed with bcrypt. Sessions use short access tokens and rotating refresh tokens in an HttpOnly cookie.
- Where a project asks for it, approving a restore needs a new authenticator code entered in the same session within the last few minutes (5 by default). The code is used up like any other, recovery codes are not accepted, and each accepted code is written to the audit log. Changing the setting, opening API approval and creating keys that can approve need a new code too.
- Two-factor secrets are encrypted like API keys and shown only while you set them up. Each code is accepted once, and the number of tries is limited per sign-in and per person.
- Recovery codes have 80 random bits each. Only a SHA-256 hash of each code, bound to its account, is stored, so they do not depend on the encryption key. A code is removed in the same step that accepts it, so it works exactly once, even when two attempts arrive together. Recovery codes count toward the same limit of tries as authenticator codes.
- Creating new recovery codes needs the authenticator app; a recovery code is not enough.
- A platform administrator can reset another person's two-factor authentication after confirming with their own password, and their own authenticator code if they use it (never a recovery code). They cannot reset their own; that needs access to the server. Every reset appears in the **Security log** under administrator activity, and the person is told by email. Administrators without two-factor authentication see a warning on every administration page.
- Data of other customers is reported as not found.
- Webhooks cannot be sent to private networks.
- Platform administrators see names, counts and system state. They cannot open your history, and their requests are logged.
- Request bodies are never written to the logs.
