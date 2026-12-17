# API credentials

A project has one or more key pairs.

| Value | Example | Secret? |
| --- | --- | --- |
| Project ID | `project_4fK…` | No |
| Public key | `undo_pk_9aB…` | No. It identifies the key |
| Secret key | `undo_sk_Zx1…` | Yes. It signs requests and is never sent |

Store them as environment variables on your server:

```bash
UNDO_PROJECT_ID=project_...
UNDO_PUBLIC_KEY=undo_pk_...
UNDO_SECRET_KEY=undo_sk_...
UNDO_API_URL=https://undo.example.com/api/v1
```

> Never use the secret key in a browser or a mobile app. Anyone could read it and write to your history.

## Rotate a key

**Rotate** creates a new pair and lets you keep the old one for an hour, a day or a week. Deploy the new key, check **Last used**, and let the old one run out.

If a key may have leaked, rotate it with **Stop it immediately**, or revoke it. A revoked key stops working at once and cannot be turned on again.

## Expiry

You can give a new key an expiry date. After that date its requests fail with `CREDENTIAL_EXPIRED`.
