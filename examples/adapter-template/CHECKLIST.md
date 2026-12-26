# Connecting an existing application (for example TechnoZ)

Read `INTEGRATION.md` first. It explains each point.

UNDO contains no code specific to any customer. This list is what has to be found out and done in the application's own backend. Nothing in it assumes how TechnoZ is built.

## 1. Inspect the code first

- [ ] Which MongoDB driver or ODM is used, and which version? The adapter needs Mongoose 6 to 9. For anything else, write `applyFields` and `recreate` by hand (see the *Restore handlers* guide).
- [ ] Is the production database a replica set or Atlas cluster? Transactions need one. Without it, the tracker records changes as PENDING and confirms them after the write.
- [ ] What are the product model, its collection and its identifier field called?
- [ ] List **every** place that writes products: admin routes, bulk import, stock changes at checkout, scheduled jobs, scripts. A write path that is not tracked will not appear in history.
- [ ] Which `pre`/`post` hooks does the model have? They do not run during a restore. Move what matters into `afterRestore`, and list calculated fields that must be restored together.
- [ ] Are prices, stock, images or specifications stored in other collections? Each needs its own handler.
- [ ] How does the application know who is signed in? That value becomes `actor`.

- Which models use virtuals, getters or a `toObject`/`toJSON` transform. UNDO ignores them; a transform that hides fields (a password hash, internal notes) means those fields must go into `excludeFields` or `ignoreFields`.
- Which field is the record's label. It must not be a private field.

## 2. Decide

- [ ] Which fields must not leave the application (`excludeFields`)? Passwords, tokens and card data are always removed.
- [ ] Should stock be restorable? Orders placed since the change make old stock numbers wrong. Consider `protectedFields: ['stock']`.
- [ ] SDK worker or webhook delivery? The worker needs no public URL.
- [ ] Image history covers metadata (URL, alt text). If image files are deleted from storage, restoring the URL does not bring the file back.

## 3. Connect

- [ ] Create a project in UNDO with the **development** environment.
- [ ] Put the credentials in the backend's environment variables, never in the React app.
- [ ] Copy `undo-adapter.js`, complete every TODO, and call `start()` after the database connects.
- [ ] Replace the writes found in step 1, one route at a time. Keep responses unchanged.

## 4. Check, on a copy of the data

- [ ] Create, update and delete a product. Each appears in UNDO with the right person and fields.
- [ ] Change only a price, restore it, and confirm that nothing else changed.
- [ ] Change a field directly in the database, then restore it. The restore must stop with a conflict.
- [ ] Delete and recreate a product. Confirm that links to it from orders and categories still work.
- [ ] Stop UNDO, change a product, start UNDO. The change must arrive afterwards.
- [ ] Run the application's own tests.

## 5. Go live

- [ ] Create a separate production project with its own keys.
- [ ] Set detection thresholds above your normal bulk edits.
- [ ] Decide who approves restores, and choose a retention period.
