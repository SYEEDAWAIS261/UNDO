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

## Protocol v2 connector keys

Protocol v2 is the next connector protocol. Today a protocol v2 connector can register itself and read back what it was granted; recording changes and restores over protocol v2 come in later releases. Keep using protocol v1 keys with the current SDK.

When you create a key, choose what it is for. The choice cannot be changed later.

| Use | Works on | Installations |
| --- | --- | --- |
| For the current SDK (protocol v1) | `/api/v1` routes only | not applicable |
| For one protocol v2 connector | `/api/v2` routes only | exactly one. The key waits until the connector's first registration ties it to that installation |
| For a hosted runtime (protocol v2) | `/api/v2` routes only | up to a number you set, each running a connector you list |

A protocol v1 key is refused on protocol v2 routes with `403 CREDENTIAL_MODE_NOT_ALLOWED`, and a protocol v2 key is refused on every protocol v1 route with `403 PROTOCOL_DOWNGRADE_REFUSED`. Every key that existed before protocol v2 stays a protocol v1 key.

Protocol v2 keys can also have two more permissions:

| Permission | Scope | Lets the key |
| --- | --- | --- |
| Register connector | `connector:register` | Register and re-register a connector installation and what it can do |
| Send snapshots | `snapshots:write` | Send snapshots and stream reconciliation (used by a later release) |

A protocol v1 key can never have them, whichever way it was made, and keys created before permissions existed keep exactly the protocol v1 permissions. Through the API, these two are sent in `connectorScopes`; `scopes` takes the protocol v1 names only, as before.

Each installation has an installation id such as `cin_k3…` and an installation key that the connector makes once and keeps. The installation key is not a secret: another key cannot join an installation by presenting it. To connect an existing installation with a new key, choose the installation when you create the key. If the installation lost its installation key, also tick **The installation lost its installation key**: its next registration may present a new one, once. That needs a confirmed authenticator code.

Rotating a protocol v2 key copies its use and its installations. The old key keeps working for its installations until it runs out, but it can never tie itself to a new one. Rotating a key for a hosted runtime, or a key that may still replace an installation key, needs what creating it needs: a confirmed authenticator code and, for a hosted runtime, the connector policy and the plan feature.

A key for a hosted runtime needs the project's connector policy to allow it, the plan feature, and a confirmed authenticator code.

**Protocol v2 connector installations** on the API keys page lists each installation, what the project granted it, and whether an active key can act for it. Revoking an installation takes it away from every key, revokes any key still waiting for its first registration with it, and its registrations are refused with `403 INSTANCE_REVOKED` until an owner restores it. After a restore, no key can act for it until you create one tied to it.

## Rotate a key

**Rotate** creates a new pair and lets you keep the old one for an hour, a day or a week. The new key keeps the old key's permissions, or fewer if you untick some; it can never get more. Deploy the new key, check **Last used**, and let the old one run out.

If a key may have leaked, rotate it with **Stop it immediately**, or revoke it. A revoked key stops working at once and cannot be turned on again.

## Expiry

You can give a new key an expiry date. After that date its requests fail with `CREDENTIAL_EXPIRED`.
