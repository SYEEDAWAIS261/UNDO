# Version history

Every committed change gives its record the next version number. A restore is a new version too. Entries are never edited.

```js
const { events, nextCursor } = await undo.getHistory({ resource: 'product', resourceId: 'p-1', limit: 20 });

const { changes } = await undo.compareVersions({ resource: 'product', resourceId: 'p-1', from: 2, to: 5 });
```

Leave out `to` to compare with the latest version.

## In the dashboard

- **Activity** lists changes of all projects. Filter by project, type, status and date, or search for a record, person, field or event ID. The filters are part of the address, so you can share them.
- **Record history** shows every version of one record and compares any two.
- **Export CSV** downloads an activity report on plans that include it. It lists which fields changed, not their values.

## Changes made without UNDO

Suppose stock goes from 10 to 4 in a database tool, and your application then changes the price. The `before` of that second change shows stock 4, while UNDO remembers 10. The event then has a `drift` entry, and the dashboard says that the field was changed without UNDO being told.

## Retention

Events older than the project's retention period are deleted permanently. Versions that depend on deleted events can no longer be rebuilt, and the API answers `HISTORY_EXPIRED`. An operator can set `ARCHIVE_DIR` to keep a compressed copy of expired events.
