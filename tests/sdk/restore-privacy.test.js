// The SDK side of a restore: excluded values never leave the application, an older server that
// cannot verify them makes the SDK refuse before writing, and no log, ledger entry or result
// carries free text or values.
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const sdk = require('@undo/sdk');
const { Undo, createMemoryLedger } = sdk;

const SECRET = 'S3CR3T-SDK-5150';
const keys = { projectId: 'project_x', publicKey: 'undo_pk_x', secretKey: 'undo_sk_verysecret' };

/** A registry with one custom handler, run the way the worker and the webhook run it. */
function setup({ excludeFields = [], handler, ledger = createMemoryLedger() } = {}) {
  const lines = [];
  const logger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((k) => [k, (...a) => lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))]));
  const onError = vi.fn();
  const undo = new Undo({ ...keys, logger, excludeFields, ledger, onRestoreError: onError, fetch: async () => new Response('{}') });
  undo.registerHandler('product', handler);
  const run = (restore) => undo.registry.execute(restore, { excludeFields, onError, ledger });
  return { undo, run, lines, onError, ledger };
}
const base = { recoveryId: 'rec_1', projectId: 'project_x', resource: 'product', resourceId: 'p1', mode: 'fields' };
const current = { accepts: { skippedFields: true, privateChecks: true }, privatePaths: [] };
const values = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, { exists: true, value: v }]));

describe('private values in results', () => {
  const restore = { ...base, ...current, changes: [{ field: 'costPrice', action: 'set', value: 10, expected: { exists: true, value: 12 } }, { field: 'price', action: 'set', value: 5, expected: { exists: true, value: 6 } }] };

  it('removes excluded values from what is reported and proves them with private checks', async () => {
    const { run } = setup({ excludeFields: ['costPrice'], handler: { applyFields: async () => ({ status: 'applied', before: values({ costPrice: 12, price: 6 }), after: values({ costPrice: 10, price: 5 }) }) } });
    const result = await run(restore);
    expect(JSON.stringify(result)).not.toMatch(/"costPrice":\{"exists":true/);
    expect(result).toMatchObject({ status: 'applied', recoveryId: 'rec_1', resource: 'product', resourceId: 'p1', redactedFields: ['costPrice'], sanitized: true });
    expect(result.privateChecks).toEqual([{ field: 'costPrice', check: 'equals_requested', ok: true }]);
    expect(result.after.price).toEqual({ exists: true, value: 5 });
  });

  it('reports a failed private check when the stored value is not the requested one', async () => {
    const { run } = setup({ excludeFields: ['costPrice'], handler: { applyFields: async () => ({ status: 'applied', before: {}, after: values({ costPrice: 11, price: 5 }) }) } });
    expect((await run(restore)).privateChecks).toEqual([{ field: 'costPrice', check: 'equals_requested', ok: false }]);
  });

  it('removes a private part nested in a list, and proves the rest of the list by value', async () => {
    const r = { ...base, ...current, changes: [{ field: 'images', action: 'set', value: [{ url: 'a', secret: SECRET }], expected: { exists: true, value: [] } }] };
    const { run } = setup({ excludeFields: ['secret'], handler: { applyFields: async () => ({ status: 'applied', before: {}, after: values({ images: [{ url: 'a', secret: SECRET }] }) }) } });
    const result = await run(r);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(result.redactedFields).toEqual(['images[].secret']);
    expect(result.privateChecks).toEqual([{ field: 'images', check: 'equals_requested', ok: true }]);
  });

  it('removes excluded values from a recreated record', async () => {
    const r = { ...base, ...current, mode: 'recreate', record: { name: 'n', costPrice: 1 } };
    const { run } = setup({ excludeFields: ['costPrice'], handler: { applyFields: async () => ({}), recreate: async () => ({ status: 'applied', record: { name: 'n', costPrice: 1 } }) } });
    const result = await run(r);
    expect(result.record).toEqual({ name: 'n' });
    expect(result.privateChecks).toEqual([{ field: 'costPrice', check: 'equals_requested', ok: true }]);
  });
});

describe('older servers (D7)', () => {
  it('refuses before calling the handler when a private value could not be verified', async () => {
    const applyFields = vi.fn();
    const { run } = setup({ excludeFields: ['costPrice'], handler: { applyFields } });
    const result = await run({ ...base, changes: [{ field: 'costPrice', action: 'set', value: 1, expected: { exists: false } }] });
    expect(result).toMatchObject({ status: 'failed', code: 'PRIVACY_NEEDS_NEWER_SERVER' });
    expect(applyFields).not.toHaveBeenCalled();
  });

  it('still restores through an older server when nothing private is involved', async () => {
    const { run } = setup({ excludeFields: ['costPrice'], handler: { applyFields: async () => ({ status: 'applied', before: values({ price: 1 }), after: values({ price: 2 }) }) } });
    expect((await run({ ...base, changes: [{ field: 'price', action: 'set', value: 2, expected: { exists: true, value: 1 } }] })).status).toBe('applied');
  });

  it('refuses before writing with the Mongoose handler too', async () => {
    const mongoose = require('mongoose');
    const conn = mongoose.createConnection();
    const model = conn.model('Gate', new mongoose.Schema({ costPrice: Number }, { bufferCommands: false }));
    const handler = sdk.createMongooseHandler({ model });
    const { run } = setup({ excludeFields: ['costPrice'], handler });
    const result = await run({ ...base, changes: [{ field: 'costPrice', action: 'set', value: 1, expected: { exists: false } }] });
    expect(result.code).toBe('PRIVACY_NEEDS_NEWER_SERVER');
  });
});

describe('errors, logs and the ledger (G)', () => {
  const restore = { ...base, ...current, changes: [{ field: 'price', action: 'set', value: 2, expected: { exists: true, value: 1 } }] };

  it('reports a code for a thrown error, never its text, and hands the error to onRestoreError only', async () => {
    const { run, lines, onError } = setup({ handler: { applyFields: async () => { throw new Error(`write failed for ${SECRET} password=hunter2`); } } });
    const result = await run(restore);
    expect(result).toMatchObject({ status: 'failed', code: 'HANDLER_EXCEPTION', errorClass: 'Error' });
    expect(result.correlationId).toMatch(/^corr_/);
    expect(JSON.stringify(result) + lines.join('\n')).not.toMatch(/S3CR3T|hunter2/);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toContain(SECRET); // the application's own hook may see it
    expect(onError.mock.calls[0][1]).toMatchObject({ correlationId: result.correlationId, recoveryId: 'rec_1' });
  });

  it('drops free text from a handler\'s result', async () => {
    const { run } = setup({ handler: { applyFields: async () => ({ status: 'failed', code: 'MY_CODE', message: `bad ${SECRET}`, error: SECRET, details: { SECRET } }) } });
    const result = await run(restore);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(result.code).toBe('MY_CODE');
  });

  it('replaces a code that is not a code', async () => {
    const { run } = setup({ handler: { applyFields: async () => ({ status: 'failed', code: `oops ${SECRET}` }) } });
    const result = await run(restore);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('keeps only the sanitized result in the ledger, and answers a replay from it', async () => {
    const ledger = createMemoryLedger();
    const applyFields = vi.fn(async () => ({ status: 'applied', before: values({ price: 1, costPrice: SECRET }), after: values({ price: 2, costPrice: SECRET }), note: SECRET }));
    const r = { ...restore, changes: [...restore.changes, { field: 'costPrice', action: 'set', value: SECRET, expected: { exists: true, value: SECRET } }] };
    const { run } = setup({ excludeFields: ['costPrice'], ledger, handler: { applyFields } });
    const first = await run(r);
    const again = await run(r);
    expect(applyFields).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ status: first.status, redactedFields: first.redactedFields, privateChecks: first.privateChecks });
    expect(JSON.stringify(again)).not.toContain(SECRET);
    expect(JSON.stringify(await ledger.get(r.recoveryId))).not.toContain(SECRET);
  });

  it('cleans an entry an older SDK left in the ledger before answering from it', async () => {
    const ledger = createMemoryLedger();
    await ledger.save('rec_1', { status: 'applied', message: `old ${SECRET}`, before: values({ costPrice: SECRET }), after: values({ costPrice: SECRET }) });
    const { run } = setup({ excludeFields: ['costPrice'], ledger, handler: { applyFields: vi.fn() } });
    const result = await run({ ...restore, changes: [{ field: 'costPrice', action: 'set', value: SECRET, expected: { exists: true, value: SECRET } }] });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('logs no secret key, payload or error text when a capture fails', async () => {
    const lines = [];
    const logger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((k) => [k, (...a) => lines.push(JSON.stringify(a))]));
    const undo = new Undo({ ...keys, logger, retryBaseMs: 1, maxRetries: 0, fetch: async () => { throw new Error(`socket closed ${SECRET}`); } });
    await undo.captureUpdate({ resource: 'product', resourceId: 1, before: { note: SECRET }, after: { note: 'x' } }).catch(() => {});
    expect(lines.join('\n')).not.toMatch(/S3CR3T|verysecret/);
  });
});

describe('labels', () => {
  const { buildEvent } = require('../../packages/sdk-node/src/validate.js');
  const input = { operation: 'UPDATE', resource: 'product', resourceId: 1, resourceLabel: SECRET, resourceLabelField: 'codename', before: {}, after: {} };

  it('does not send a label whose field is excluded, at any depth or by its parent', () => {
    for (const excludeFields of [['codename'], ['profile'], ['profile.codename']]) {
      const event = buildEvent({ ...input, resourceLabelField: excludeFields[0] === 'codename' ? 'codename' : 'profile.codename' }, { excludeFields });
      expect(JSON.stringify(event), excludeFields.join()).not.toContain(SECRET);
    }
  });

  it('sends a label with the field it comes from otherwise, and refuses an unsafe field', () => {
    expect(buildEvent(input, { excludeFields: ['other'] })).toMatchObject({ resourceLabel: SECRET, resourceLabelField: 'codename' });
    expect(() => buildEvent({ ...input, resourceLabelField: '$where' }, { excludeFields: [] })).toThrow(/field path/);
  });
});
