'use strict';

const crypto = require('node:crypto');
const { HandlerRegistry } = require('@undo/integration-core');
const { STORED_STATE_OPTIONS } = require('@undo/shared');
const { HttpTransport } = require('./http');
const { verifyWebhook, signedResponse } = require('./webhooks');
const { validateConfig, buildEvent, hasChanges, requireText, toId } = require('./validate');
const { UndoConfigError, UndoValidationError } = require('./errors');

const enc = encodeURIComponent;

const DEFAULTS = {
  baseUrl: 'http://localhost:4000/api/v1',
  timeoutMs: 5000,
  maxRetries: 3,
  retryBaseMs: 200,
  failMode: 'closed',
  excludeFields: [],
};

class Undo {
  #webhookSecret;

  #worker = null;

  /**
   * @param {object} options
   * @param {string} options.projectId
   * @param {string} options.publicKey
   * @param {string} options.secretKey
   * @param {string} [options.webhookSecret] needed only for webhookHandler()
   * @param {string} [options.baseUrl]
   * @param {number} [options.timeoutMs] per attempt
   * @param {number} [options.maxRetries]
   * @param {'open'|'closed'} [options.failMode]
   *   closed: a capture that cannot reach UNDO throws, so the caller can stop the write.
   *   open:   it returns { captured: false } and calls onCaptureError. The change is not in UNDO.
   * @param {string[]} [options.excludeFields] removed before anything leaves this process
   * @param {(error: Error, event: object) => void} [options.onCaptureError]
   * @param {object} [options.ledger] remembers finished restores; use createMongoLedger in production
   * @param {object} [options.logger] console-compatible. Gets codes and identifiers only, never values
   * @param {(error: Error, info: { correlationId: string, recoveryId: string }) => void} [options.onRestoreError]
   *   receives the full error of a failed restore. It stays in your application: decide yourself
   *   where it may go. The result sent to UNDO carries only a code and the same correlationId.
   */
  constructor(options) {
    const config = { ...DEFAULTS, logger: console, ...options };
    validateConfig(config);
    this.projectId = config.projectId;
    this.failMode = config.failMode;
    this.excludeFields = config.excludeFields;
    this.onCaptureError = config.onCaptureError;
    this.onRestoreError = config.onRestoreError;
    this.logger = config.logger;
    this.#webhookSecret = config.webhookSecret;
    this.registry = new HandlerRegistry({ ledger: config.ledger });
    // Not enumerable, so logging the client does not print the secret key.
    Object.defineProperty(this, 'http', {
      enumerable: false,
      value: new HttpTransport({ ...config, fetchImpl: config.fetch || globalThis.fetch }),
    });
  }

  /** Confirms that the credentials work. */
  async ping() {
    return (await this.http.request('GET', '/integrations/ping')).data;
  }

  // ---------------------------------------------------------------- capture

  /**
   * Records a change. The event starts as PENDING unless `status: 'COMMITTED'` is passed,
   * because UNDO accepting a change does not prove that your database write succeeded.
   * Call commit(), fail() or cancel() on the result after your write.
   */
  async capture(change) {
    const event = { idempotencyKey: crypto.randomUUID(), ...buildEvent(change, this) };
    if (!hasChanges(event)) return this.#captured({ skipped: true, reason: 'NO_CHANGES' });
    try {
      const { data } = await this.http.request('POST', '/events', { body: event, idempotent: true });
      return this.#captured(data);
    } catch (error) {
      if (!error.retryable || this.failMode === 'closed') throw error;
      this.logger.error?.(`[undo] Change to ${event.resource} ${event.resourceId} was NOT recorded: ${describeError(error)}`);
      this.onCaptureError?.(error, event);
      return this.#captured({ captured: false, error });
    }
  }

  #captured({ event, ...rest }) {
    const settle = (action) => async (details) => (event ? this[action](event.id, details) : null);
    return { captured: Boolean(event), event: event || null, id: event?.id || null, ...rest, commit: settle('commit'), fail: settle('fail'), cancel: settle('cancel') };
  }

  captureCreate(change) { return this.capture({ ...change, operation: 'CREATE' }); }

  /** Pass `after`, or `patch` with only the fields that change. */
  captureUpdate({ patch, ...change }) {
    const after = patch ? { ...toPlain(change.before), ...patch } : change.after;
    return this.capture({ ...change, after, operation: 'UPDATE' });
  }

  captureDelete(change) { return this.capture({ ...change, operation: 'DELETE' }); }

  /**
   * Records up to 500 changes in one request. Each item succeeds or fails on its own.
   * @returns {{ results: Array<{ ok: boolean, event?: object, error?: object }> }}
   */
  async captureBatch(changes, { throwOnError = false } = {}) {
    if (!Array.isArray(changes) || !changes.length) throw new UndoValidationError('captureBatch() needs a non-empty array');
    if (changes.length > 500) throw new UndoValidationError('captureBatch() accepts at most 500 changes');
    const events = changes.map((c) => ({ idempotencyKey: crypto.randomUUID(), ...buildEvent(c, this) }));
    try {
      return (await this.http.request('POST', '/events/batch', { body: { events }, idempotent: true })).data;
    } catch (error) {
      if (throwOnError || !error.retryable || this.failMode === 'closed') throw error;
      for (const event of events) this.onCaptureError?.(error, event);
      this.logger.error?.(`[undo] ${events.length} changes were NOT recorded: ${describeError(error)}`);
      return { results: events.map(() => ({ ok: false, error: { code: error.code, message: error.message } })) };
    }
  }

  /** Confirms that your database write succeeded. Only committed events can be restored. */
  commit(eventId) { return this.#settle(eventId, 'commit'); }

  fail(eventId, { reason } = {}) { return this.#settle(eventId, 'fail', reason); }

  cancel(eventId, { reason } = {}) { return this.#settle(eventId, 'cancel', reason); }

  async #settle(eventId, action, reason) {
    const { data } = await this.http.request('POST', `/events/${enc(requireText(eventId, 'eventId'))}/${action}`, {
      body: reason ? { reason: String(reason).slice(0, 500) } : {}, idempotent: true,
    });
    return data;
  }

  /**
   * Records a change, runs `write`, then marks the event committed or failed.
   * The write's own error is always rethrown. If the confirmation cannot be delivered the event
   * stays PENDING and reconcile() can settle it later.
   */
  async track(change, write) {
    const captured = await this.capture({ ...change, status: 'PENDING' });
    let value;
    try {
      value = await write();
    } catch (error) {
      await captured.fail({ reason: describeError(error) }).catch((e) => this.#unconfirmed(captured, e));
      throw error;
    }
    await captured.commit().catch((e) => this.#unconfirmed(captured, e));
    return value;
  }

  #unconfirmed(captured, error) {
    this.logger.warn?.(`[undo] Event ${captured.id} is still PENDING because its result could not be delivered: ${describeError(error)}`);
  }

  /**
   * Settles events left PENDING by a crash or an outage.
   * `inspect(event)` looks at your database and returns 'commit', 'fail', 'cancel', or null to leave it.
   */
  async reconcile(inspect, { olderThanMs = 60_000, limit = 100 } = {}) {
    const { data } = await this.http.request('GET', '/events', {
      query: { status: 'PENDING', to: new Date(Date.now() - olderThanMs).toISOString(), limit, sort: 'asc', include: 'changes' },
    });
    const summary = { checked: data.length, commit: 0, fail: 0, cancel: 0, left: 0 };
    for (const event of data) {
      const decision = await inspect(event);
      if (!['commit', 'fail', 'cancel'].includes(decision)) { summary.left += 1; continue; }
      await this[decision](event.id, { reason: 'Settled by reconciliation' });
      summary[decision] += 1;
    }
    return summary;
  }

  // ---------------------------------------------------------------- history

  /** @returns {{ events: object[], nextCursor: string|null }} newest first */
  async getHistory({ resource, resourceId, limit, cursor } = {}) {
    const path = `/resources/${enc(requireText(resource, 'resource'))}/${enc(toId(resourceId))}/history`;
    const { data, meta } = await this.http.request('GET', path, { query: { limit, cursor } });
    return { events: data, nextCursor: meta?.nextCursor || null };
  }

  /** Field-by-field difference between two versions of a record. `to` defaults to the latest version. */
  async compareVersions({ resource, resourceId, from, to }) {
    if (!Number.isInteger(from)) throw new UndoValidationError('"from" must be a version number');
    const path = `/resources/${enc(requireText(resource, 'resource'))}/${enc(toId(resourceId))}/compare`;
    return (await this.http.request('GET', path, { query: { from, to } })).data;
  }

  async getEvent(eventId) {
    return (await this.http.request('GET', `/events/${enc(requireText(eventId, 'eventId'))}`)).data;
  }

  // ---------------------------------------------------------------- recovery

  /** Shows what a restore would change. Nothing is written. */
  async previewRestore({ eventId, fields, mode, target }) {
    return (await this.http.request('POST', '/recovery/preview', { body: { eventId, fields, mode, target }, idempotent: true })).data;
  }

  /**
   * Requests a restore. It then waits for approval in the UNDO dashboard, unless the project
   * owner has allowed API-approved restores in the project settings.
   */
  async restore({ eventId, fields, mode, target, reason, acknowledgeNewerChanges, idempotencyKey = crypto.randomUUID() }) {
    requireText(eventId, 'eventId');
    const preview = await this.previewRestore({ eventId, fields, mode, target });
    return (await this.http.request('POST', '/recovery/requests', {
      body: { eventId, fields, mode, target, reason, acknowledgeNewerChanges, expectedVersion: preview.currentVersion, idempotencyKey },
      idempotent: true,
    })).data;
  }

  async getRestore(recoveryId) {
    return (await this.http.request('GET', `/recovery/requests/${enc(requireText(recoveryId, 'recoveryId'))}`)).data;
  }

  // ---------------------------------------------------------------- incidents

  /** Opens an incident from your own monitoring. */
  async createIncident({ title, description, severity = 'medium', resource, actor, idempotencyKey = crypto.randomUUID() }) {
    requireText(title, 'title');
    return (await this.http.request('POST', '/incidents', {
      body: { title, description, severity, resource, actor, idempotencyKey }, idempotent: true,
    })).data;
  }

  // ---------------------------------------------------------------- applying restores

  /** Registers how approved restores are applied for one resource type. */
  registerHandler(resource, handler) {
    this.registry.register(resource, handler);
    return this;
  }

  /** Tells UNDO which resources this application can restore. Call once at startup. */
  async syncHandlers() {
    const resources = this.registry.describe();
    if (!resources.length) throw new UndoValidationError('Register at least one handler before calling syncHandlers()');
    return (await this.http.request('PUT', '/integrations', { body: { resources }, idempotent: true })).data;
  }

  /** Verifies a webhook from UNDO and returns its payload. Throws when verification fails. */
  verifyWebhook({ rawBody, headers, toleranceSeconds }) {
    return verifyWebhook({ rawBody, headers, secret: this.#webhookSecret, toleranceSeconds });
  }

  /**
   * Express handler for webhook delivery. Mount it with the raw body parser:
   *   app.post('/undo/webhook', express.raw({ type: 'application/json' }), undo.webhookHandler());
   */
  webhookHandler() {
    if (!this.#webhookSecret) throw new UndoConfigError('"webhookSecret" is required to receive webhooks');
    return async (req, res) => {
      let payload;
      try {
        payload = this.verifyWebhook({ rawBody: req.body, headers: req.headers });
        if (payload.projectId !== this.projectId) throw new UndoValidationError('This webhook belongs to a different project');
      } catch (error) {
        this.logger.warn?.(`[undo] Rejected webhook: ${describeError(error)}`);
        res.status(401).json({ error: 'Webhook verification failed' });
        return;
      }
      const result = payload.type === 'restore.requested'
        ? await this.registry.execute(payload.restore, this.#restoreOptions())
        : { status: 'ok', projectId: this.projectId, resources: this.registry.describe() };
      const signed = signedResponse(this.#webhookSecret, payload.deliveryId, result);
      res.status(200).set(signed.headers).send(signed.body);
    };
  }

  #restoreOptions() {
    return { excludeFields: this.excludeFields, onError: this.onRestoreError };
  }

  /**
   * Applies approved restores by asking UNDO for them, so no public URL is needed.
   * Safe to run in several processes: each restore is leased to one of them.
   */
  startRestoreWorker({ intervalMs = 2000 } = {}) {
    if (this.#worker) return this.#worker;
    let stopped = false;
    let timer;
    const tick = async () => {
      try {
        await this.runPendingRestores();
      } catch (error) {
        this.logger.warn?.(`[undo] Could not check for restores: ${describeError(error)}`);
      }
      if (!stopped) timer = setTimeout(schedule, intervalMs);
    };
    let current = null;
    const schedule = () => { current = tick(); };
    schedule();
    this.#worker = {
      stop: async () => { stopped = true; clearTimeout(timer); await current; clearTimeout(timer); this.#worker = null; },
    };
    return this.#worker;
  }

  /** Fetches and applies approved restores once. Returns the results. */
  async runPendingRestores() {
    const { data: restores } = await this.http.request('POST', '/integrations/restores/claim', { body: {}, idempotent: true });
    const results = [];
    let undelivered;
    for (const restore of restores) {
      const result = await this.registry.execute(restore, this.#restoreOptions());
      results.push(result);
      try {
        await this.http.request('POST', `/integrations/restores/${enc(restore.recoveryId)}/result`, {
          body: { leaseId: restore.leaseId, result }, idempotent: true,
        });
      } catch (error) {
        // The others still have to run. UNDO hands this one out again when its lease ends, and the
        // ledger then answers without writing twice.
        this.logger.warn?.(`[undo] The result of restore ${restore.recoveryId} could not be delivered: ${describeError(error)}`);
        undelivered = error;
      }
    }
    if (undelivered) throw undelivered;
    return results;
  }
}

// A Mongoose document gives its stored state: no virtuals, getters or transform.
const toPlain = (value) => (typeof value?.toObject === 'function' ? value.toObject(STORED_STATE_OPTIONS) : value);

/** What a log line may say about an error: its code and HTTP status, never its message. */
const describeError = (error) => `${typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : (typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error.name) ? error.name : 'Error')}${Number.isInteger(error?.status) ? ` (HTTP ${error.status})` : ''}`;

module.exports = { Undo };
