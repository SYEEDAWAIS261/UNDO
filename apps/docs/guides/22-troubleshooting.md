# Troubleshooting

## The project says "Not connected yet"

UNDO has not received a correctly signed request. Run `await undo.ping()` and read the error.

| Code | Check |
| --- | --- |
| `NETWORK_ERROR` | `baseUrl`. It must end in `/api/v1` |
| `INVALID_CREDENTIALS` | The public key |
| `INVALID_SIGNATURE` | The secret key. A proxy that changes the path or the body also breaks the signature |
| `TIMESTAMP_OUT_OF_RANGE` | The clock of your server. Turn on time synchronization |
| `INSUFFICIENT_SCOPE` | The key lacks a permission for that call. The message names it. Create a key with it, or rotate this one into a narrower one if the call is not needed |

## Events stay "Not confirmed"

Your code captured the change but never called `commit()`. Use `track()` or the Mongoose tracker. Settle old ones with `undo.reconcile()` or on the event's page.

## The restore button is not shown

You need the member or owner role, and the event must be committed.

## "No restore handler is registered"

Call `undo.registerHandler()` and then `await undo.syncHandlers()` when your application starts. The resource name must match the one you send with changes, including upper and lower case.

## An approved restore keeps waiting

With the SDK worker, your application must call `undo.startRestoreWorker()` and keep running. **Integrations** shows when it last checked.

With a webhook, use **Send test** and read the delivery log.

## The restore ended in a conflict

The live value was not the one UNDO expected, so nothing was written. Open a new preview: it now shows the value that was found.

## A change is missing

It probably did not go through the SDK. Look for direct database writes, scripts and scheduled jobs. With the outbox, check `await outbox.stats()` for waiting or rejected items. Waiting items are sent by themselves once the cause in their `lastError` is gone.

## Two-factor codes are refused

Check that the time on your phone is set automatically: codes depend on the clock. Each code works once, so wait for the next one after a refused try. Without your phone, choose **Use a recovery code instead** on the code step. If you have neither, ask the administrator of your installation to reset your two-factor authentication (see **Account creation**).

## Webhook test fails with "not signed correctly"

The webhook secret differs, or your route parsed the body before the SDK saw it. Put the route above `express.json()` and use `express.raw({ type: 'application/json' })`.

## Emails do not arrive

Without `SMTP_URL` no email is sent. In development, read them in the [development outbox](/dev/outbox).
