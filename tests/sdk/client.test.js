import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const { Undo, createMemoryLedger } = createRequire(import.meta.url)('@undo/sdk');

const quiet = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const keys = { projectId: 'project_x', publicKey: 'undo_pk_x', secretKey: 'undo_sk_verysecret' };
const respond = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const ok = (data = { event: { id: 'evt_1' } }) => respond(200, { success: true, data });
const fail = (status, code = 'X') => respond(status, { success: false, error: { code, message: 'm', requestId: 'r' } });

/** A client whose network answers come from a list. The last one repeats. */
function client(answers, options = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), ...init, json: init.body && JSON.parse(init.body) });
    const next = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (next instanceof Error) throw next;
    return next();
  };
  return { undo: new Undo({ ...keys, logger: quiet, retryBaseMs: 1, fetch, ...options }), calls };
}
const change = { resource: 'product', resourceId: 1, before: { price: 1 }, after: { price: 2 } };

describe('configuration', () => {
  it.each([['projectId', ''], ['publicKey', 'undo_sk_x'], ['secretKey', undefined], ['baseUrl', 'nope'], ['failMode', 'maybe']])('rejects a bad %s', (name, value) => {
    expect(() => new Undo({ ...keys, [name]: value })).toThrow(expect.objectContaining({ code: 'CONFIG_ERROR' }));
  });

  it('does not expose the secret key when the client is logged', async () => {
    const { undo } = client([ok], { webhookSecret: 'undo_whsec_hidden' });
    const { inspect } = await import('node:util');
    expect(inspect(undo, { depth: 5 }) + JSON.stringify(undo)).not.toMatch(/verysecret|whsec_hidden/);
  });
});

describe('validation', () => {
  it.each([
    ['no resource', { ...change, resource: '' }], ['no id', { ...change, resourceId: undefined }],
    ['no before', { ...change, before: undefined }], ['not an object', { ...change, after: 5 }],
    ['not serializable', { ...change, after: { a: NaN } }], ['actor without id', { ...change, actor: {} }],
  ])('rejects an update with %s before sending anything', async (_n, input) => {
    const { undo, calls } = client([ok]);
    await expect(undo.captureUpdate(input)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a delete without the record, because it could not be recovered', async () => {
    await expect(client([ok]).undo.captureDelete({ resource: 'a', resourceId: 1 })).rejects.toThrow(/recovered/);
  });

  it('removes excluded and prohibited fields before they leave the process', async () => {
    const { undo, calls } = client([ok], { excludeFields: ['cost'] });
    await undo.captureCreate({ resource: 'a', resourceId: 1, after: { name: 'n', cost: 9, password: 'pw' } });
    expect(calls[0].json.after).toEqual({ name: 'n' });
    expect(calls[0].body).not.toContain('pw');
    expect(calls[0].json.redactedFields).toEqual(['cost', 'password']);
  });
});

describe('transport', () => {
  it('signs each attempt with a new nonce but keeps the idempotency key', async () => {
    const { undo, calls } = client([() => fail(503), new TypeError('fetch failed'), ok]);
    await undo.captureUpdate(change);
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.headers['x-undo-nonce'])).size).toBe(3);
    expect(new Set(calls.map((c) => c.json.idempotencyKey)).size).toBe(1);
    expect(calls[0].headers['x-undo-signature']).toMatch(/^v1=[0-9a-f]{64}$/);
  });

  it('does not retry client errors', async () => {
    const { undo, calls } = client([() => fail(400, 'VALIDATION_ERROR')]);
    await expect(undo.captureUpdate(change)).rejects.toMatchObject({ name: 'UndoApiError', status: 400, requestId: 'r' });
    expect(calls).toHaveLength(1);
  });

  it('retries rate limits but not an exhausted plan', async () => {
    const limited = client([() => fail(429, 'RATE_LIMITED'), ok]);
    await limited.undo.captureUpdate(change);
    expect(limited.calls).toHaveLength(2);
    const quota = client([() => fail(402, 'USAGE_LIMIT_EXCEEDED')]);
    await expect(quota.undo.captureUpdate(change)).rejects.toMatchObject({ status: 402 });
    expect(quota.calls).toHaveLength(1);
  });

  it('times out', async () => {
    const fetch = (_u, { signal }) => new Promise((_r, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    const undo = new Undo({ ...keys, logger: quiet, fetch, timeoutMs: 20, maxRetries: 0 });
    await expect(undo.ping()).rejects.toThrow('did not answer within 20ms');
  });
});

describe('failure modes', () => {
  const down = [new TypeError('fetch failed')];
  it('closed: throws so the caller can stop the write', async () => {
    const write = vi.fn();
    const { undo } = client(down, { maxRetries: 0 });
    await expect(undo.track({ ...change, operation: 'UPDATE' }, write)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(write).not.toHaveBeenCalled();
  });

  it('open: lets the write continue and reports the lost change loudly', async () => {
    const onCaptureError = vi.fn();
    const { undo } = client(down, { maxRetries: 0, failMode: 'open', onCaptureError });
    expect(await undo.track({ ...change, operation: 'UPDATE' }, async () => 'saved')).toBe('saved');
    expect(onCaptureError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ resourceId: '1' }));
    expect(quiet.error).toHaveBeenCalledWith(expect.stringContaining('NOT recorded'));
  });

  it('open: still throws for mistakes in the request', async () => {
    await expect(client([() => fail(400)], { failMode: 'open' }).undo.captureUpdate(change)).rejects.toMatchObject({ status: 400 });
  });

  it('does not hide a successful write when only the confirmation fails', async () => {
    const { undo } = client([ok, new TypeError('fetch failed')], { maxRetries: 0 });
    expect(await undo.track({ ...change, operation: 'UPDATE' }, async () => 'saved')).toBe('saved');
    expect(quiet.warn).toHaveBeenCalledWith(expect.stringContaining('still PENDING'));
  });
});

describe('restore handlers', () => {
  const restore = { recoveryId: 'rec_1', resource: 'a', resourceId: '1', mode: 'fields', changes: [{ field: 'x', action: 'set', value: 1, expected: { exists: false } }] };

  it('answers "unsupported" for unknown resources and reports thrown errors', async () => {
    const { undo } = client([ok]);
    expect(await undo.registry.execute(restore)).toMatchObject({ status: 'unsupported' });
    undo.registerHandler('a', { applyFields: async () => { throw new Error('boom'); } });
    // The error's own text never leaves the application (it can quote values): a code, the class
    // and a correlation ID do. The full error goes only to onError.
    const seen = [];
    const thrown = await undo.registry.execute(restore, { onError: (error, info) => seen.push([error.message, info.correlationId]) });
    expect(thrown).toMatchObject({ status: 'failed', code: 'HANDLER_EXCEPTION', errorClass: 'Error' });
    expect(JSON.stringify(thrown)).not.toContain('boom');
    expect(seen).toEqual([['boom', thrown.correlationId]]);
    expect(await undo.registry.execute({ ...restore, mode: 'recreate' })).toMatchObject({ status: 'unsupported' });
    expect(await undo.registry.execute({ ...restore, changes: [{ field: '__proto__.x' }] })).toMatchObject({ status: 'failed' });
  });

  it('remembers successes but allows a retry after a failure', async () => {
    const { undo } = client([ok], { ledger: createMemoryLedger() });
    const applyFields = vi.fn().mockResolvedValueOnce({ status: 'failed' }).mockResolvedValue({ status: 'applied' });
    undo.registerHandler('a', { applyFields });
    await undo.registry.execute(restore);
    await undo.registry.execute(restore);
    await undo.registry.execute(restore);
    expect(applyFields).toHaveBeenCalledTimes(2);
  });
});

it('reports "skipped" for an update without changes, without a request', async () => {
  const { undo, calls } = client([ok]);
  const result = await undo.captureUpdate({ ...change, after: { price: 1 } });
  expect(result).toMatchObject({ captured: false, skipped: true });
  expect(await result.commit()).toBeNull();
  expect(calls).toHaveLength(0);
});

describe('version', () => {
  const sdk = createRequire(import.meta.url)('@undo/sdk');

  it('exports its version and sends it in the form earlier SDKs used, then the Node.js version', async () => {
    expect(sdk.version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    const { undo, calls } = client([ok]);
    await undo.capture({ ...change, operation: 'UPDATE' });
    expect(calls[0].headers['user-agent']).toBe(`undo-sdk-node/${sdk.version} node/${process.versions.node}`);
    // The prefix that servers and logs may already read is unchanged.
    expect(calls[0].headers['user-agent'].split(' ')[0]).toMatch(/^undo-sdk-node\/\S+$/);
  });
});
