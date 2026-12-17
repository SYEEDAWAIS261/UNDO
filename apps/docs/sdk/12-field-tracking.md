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
