# Granular recovery

## What you can restore

| Choice | Result |
| --- | --- |
| One or more fields of a change | Only those fields go back to their value before the change |
| Return record to this version | Every field goes back to that version |
| Restore a deleted record | The record is created again with its original ID |

## The steps

1. **Preview.** You see the current value next to the old one. Nothing is written.
2. **Request.** UNDO checks that the record has not changed since the preview.
3. **Approve.** A person with the right role approves. If the project asks for it, they first enter a new code from their authenticator app.
4. **Apply.** Your application receives the new value together with the value it should find.
5. **Verify.** Your application reports the stored values, and UNDO compares them.

```js
const preview = await undo.previewRestore({ eventId: 'evt_...', fields: ['price'] });
console.log(preview.items);
// [{ field: 'price', current: { exists: true, value: 58000 }, target: { exists: true, value: 85000 }, ... }]

const request = await undo.restore({ eventId: 'evt_...', fields: ['price'], reason: 'Typed wrong' });
console.log(request.status); // PENDING_APPROVAL

const later = await undo.getRestore(request.id);
```

## Conflicts

A restore never replaces newer work silently.

| What happened | Result |
| --- | --- |
| The field changed again after the mistake | You must confirm. The SDK needs `acknowledgeNewerChanges: true` |
| The record changed between preview and request | `VERSION_CONFLICT`. Open a new preview |
| It changed between request and approval | Status `CONFLICT`. Nothing is written |
| The live value is not what UNDO expects | Status `CONFLICT`. Nothing is written, and the value that was found is added to history |

Changes of *other* fields do not stop a restore.

## Status

`PENDING_APPROVAL` → `QUEUED` → `EXECUTING` → `SUCCEEDED`, `FAILED` or `CONFLICT`. A request nobody approves ends as `EXPIRED` after 7 days. An approved one your application does not pick up fails after 24 hours.

## Many records at once

Open an incident, select the records and choose **Restore**. UNDO creates one request per record in one group, and you approve the group. If the rule watches a single field, only that field is restored. Where the project asks for a new authenticator code, one code covers the whole group.

## Limits

- Only reported, committed changes can be restored.
- Effects outside your database, such as sent emails, cannot be taken back.
- Stock and balances deserve care: orders made since the change are not part of the old number.
