# Field-level tracking

UNDO compares `before` and `after` and stores each difference on its own.

```json
{
  "changes": [
    { "field": "price", "before": 85000, "after": 58000 },
    { "field": "specs.ram", "before": "8 GB", "after": "16 GB" },
    { "field": "discount", "before": 10 },
    { "field": "badge", "after": "New" }
  ]
}
```

## Rules

- Nested objects are followed. `specs.ram` can be restored without touching `specs.cpu`.
- Arrays are one value. They are compared and restored as a whole, because positions may have moved since.
- A missing `before` means the field did not exist. A missing `after` means it was removed. Both differ from `null`.
- An object with a key that contains a dot or starts with `$` is treated as one value.
- The order of keys does not matter.

## Values

| Your value | Stored as |
| --- | --- |
| Date | ISO text. Mongoose turns it back into a date |
| ObjectId | Text |
| BigInt, Decimal128 | Text |
| Map, Set | Object, array |
| `undefined`, functions | Left out |
| Binary, `NaN`, circular references | Refused with an error, because they could not be restored correctly |

## Private fields

These are always removed, in the SDK and again on the server: names that contain password, passphrase, API key, private key, card number or security code, names that end in token or secret, and cvv, cvc, pin, otp, pan, ssn, authorization and cookie.

Add your own in the project settings or in the SDK:

```js
const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  excludeFields: ['costPrice', 'customer.phone'],
});
```

`costPrice` matches at any depth. `customer.phone` matches only that path. The event lists the names of removed fields, never their values.

> Removal is based on field names. A password inside a free-text field is not recognized.

If something was removed from inside an array or object, that value cannot be restored, because writing it back would erase the private part from the live record.

### Stored data only

UNDO records what is stored. With Mongoose, the tracker reads documents without virtuals, getters or the schema's `toObject` transform, whatever the schema or `mongoose.set('toObject', …)` says. If your schema has a `toObject` transform that hides fields (a password hash, for example), UNDO now sees those fields: add them to `excludeFields` or `ignoreFields`. The tracker logs one warning per schema with a transform.

If you pass a Mongoose document to `capture()` yourself, it is read the same way. Objects from other libraries are read with their `toJSON()`, which may return display values: pass plain stored data instead.

### Labels

A record's label (`labelField`) is shown wherever the record is named. The tracker does not send a label that comes from an excluded or ignored field, and it tells UNDO which field the label came from (`resourceLabelField`), so UNDO hides the label wherever that field is private. Labels of unknown origin (older SDKs, `capture()` without `resourceLabelField`) are hidden on records with private fields. Notifications and emails never contain labels: they name records by type and identifier.

UNDO also refuses to store a label whose `resourceLabelField` the project excludes now or excluded before, or whose name is always removed (a password, a token), whoever sends it. Search by label never finds a record that has private fields, even where its label is shown, so that search cannot reveal a label that is hidden elsewhere. Search such records by type and identifier.

### Hiding in history

Once a path is private in a record's history, UNDO keeps hiding it there: in activity, record history, comparisons, previews, restore requests, incidents, the dashboard and exports, and restores never write it back, from any version. It stays hidden if you later remove it from the project's excluded fields, and it is limited to that record (project settings apply to their project only).

This is hiding, not deletion. The stored events, retention archives and database backups still contain what was recorded before. See [Security best practices](/docs/security).
