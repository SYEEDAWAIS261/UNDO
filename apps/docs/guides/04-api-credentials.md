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

Each installation has an installation id such as `cin_k3…` and an installation key that the connector makes once and keeps. The installation key is not a secret: another key cannot join an installation by presenting it. To connect an existing installation with a new key, choose the installation when you create the key; such a key can act for it at once, so it needs a confirmed authenticator code, as restoring an installation does. If the installation lost its installation key, also tick **The installation lost its installation key**: its next registration may present a new one, once.

Rotating a protocol v2 key copies its use and its installations. Narrowing only its protocol v1 permissions keeps its protocol v2 ones (`connectorScopes`), and the other way round; through the API, send `exactScopes: true` to make the lists you send the whole new set, so a kind you leave out is dropped. The old key keeps working for its installations until it runs out, but it can never tie itself to a new one. Rotating a key for a hosted runtime, or a key that may still replace an installation key, needs what creating it needs: a confirmed authenticator code and, for a hosted runtime, the connector policy and the plan feature.

A key for a hosted runtime needs the project's connector policy to allow it, the plan feature, and a confirmed authenticator code.

**Protocol v2 connector installations** on the API keys page lists each installation, its health, when it was last seen, whether its key is its own or a hosted runtime's, and what the project granted it. Installations send a heartbeat every minute, or as often as the connector policy says; the health column reads:

| Health | Means |
| --- | --- |
| Healthy | Heartbeats arrive on time |
| Degraded | Its last heartbeat reported a problem. The error codes and counts it sent are shown beside it |
| Not responding | No heartbeat for more than three intervals |
| Manifest changed | It reports another manifest than the one granted. It should register again |
| No active key | No usable key holds it. Create a key tied to it |
| Revoked | An owner revoked it |
| No heartbeat yet | It registered but has not sent a heartbeat |

Installations that are not responding, degraded, report another manifest or have no active key are counted at the top of the list.

**Connector policy**, below the list, limits what installations are granted, whatever they declare: the highest field restore level, checked writes, recreating deleted records, automatic retries, capture modes, restore groups across installations, the heartbeat interval, and multi-instance keys for hosted runtimes. Only owners can change it. Every change raises the policy revision and recomputes every installation's grants. Allowing multi-instance keys needs a confirmed authenticator code and a plan with the feature; lowering the plan later stops new hosted-runtime installations, while installations that already exist can still register again. Revoking an installation takes it away from every key, revokes any key still waiting for its first registration with it, and its registrations are refused with `403 INSTANCE_REVOKED` until an owner restores it. After a restore, no key can act for it until you create one tied to it.

## Rotate a key

**Rotate** creates a new pair and lets you keep the old one for an hour, a day or a week. The new key keeps the old key's permissions, or fewer if you untick some; it can never get more. It also keeps the old key's expiry date. Deploy the new key, check **Last used**, and let the old one run out. An expired key cannot be rotated (`409 CREDENTIAL_EXPIRED`): create a new one.

A project can have 10 usable keys: active and not expired. Revoked and expired keys do not count. While a rotation's grace period keeps the old key working, both count; with **Stop it immediately** the count does not change, so a key can always be replaced at once, even in a project that has more keys than the limit. A creation, or a rotation with a grace period, past the limit is refused with `409 TOO_MANY_KEYS`.

If a rotation answers `503 WRITE_NOT_CONFIRMED`, it may have happened without showing the new secret. Reload the keys page: if a replacement is listed, rotate that replacement with **Stop it immediately** to get a secret you can see.

If a key may have leaked, rotate it with **Stop it immediately**, or revoke it. A revoked key stops working at once and cannot be turned on again.

## Expiry

You can give a new key an expiry date. After that date its requests fail with `CREDENTIAL_EXPIRED`.
