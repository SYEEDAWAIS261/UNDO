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

## Permissions

Each key may do only what it was given. Choose the smallest set that the application needs.

| Permission | Scope | Lets the key |
| --- | --- | --- |
| Record changes | `events:write` | Send changes, settle its pending changes, and list pending changes to reconcile them |
| Apply restores | `restores:handle` | Register what it can restore, take approved restores and report their results |
| Read history | `history:read` | Read recorded changes, record history, restore previews, restore requests and incidents |
| Request restores | `restores:request` | Create and cancel restore requests. Needs Read history as well |
| Approve restores | `restores:approve` | Approve restores that an API key requested, and only when the project allows API approval |
| Report incidents | `incidents:write` | Open incidents from its own monitoring |

**New key** offers three choices:

- **Application connector** (recommended): Record changes and Apply restores. This is all a backend needs to record changes and apply approved restores.
- **Developer**: also Read history, Request restores and Report incidents, for your own scripts and tools.
- **Custom**: any permissions you choose. Approve restores is offered only here. In a project that asks for a new authenticator code before approving, creating or rotating such a key asks for one too.

The key created with a new project has the Developer permissions. A key created through the API without `scopes` gets the Application connector permissions.

Permissions cannot be changed after a key is created. To change them, rotate the key. Keys created before permissions existed keep full access and are shown as **Full access** until you rotate them.

A request that needs a permission the key lacks is refused with `403 INSUFFICIENT_SCOPE`, and the key's row on the **API keys** page shows the refusal. `await undo.ping()` returns the key's scopes.

## Rotate a key

**Rotate** creates a new pair and lets you keep the old one for an hour, a day or a week. The new key keeps the old key's permissions, or fewer if you untick some; it can never get more. Deploy the new key, check **Last used**, and let the old one run out.

If a key may have leaked, rotate it with **Stop it immediately**, or revoke it. A revoked key stops working at once and cannot be turned on again.

## Expiry

You can give a new key an expiry date. After that date its requests fail with `CREDENTIAL_EXPIRED`.
