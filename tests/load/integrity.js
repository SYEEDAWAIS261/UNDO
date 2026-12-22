// Exact integrity check after a load run, read-only against UNDO's database.
//
// Every acknowledged change carries the run id and its number in its record's sequence (metadata).
// The check proves, per record, that:
//   - every acknowledged change is stored and committed (nothing lost)
//   - no change is stored twice (no duplicates), also after lost answers and retries
//   - versions are 1..n without gaps, and follow the sequence (ordering)
//   - the record's last known state is the last change that was sent
import mongoose from 'mongoose';
import { decodePayload } from '../../apps/api/src/utils/payload.js';

/**
 * `expected`: Map resourceId -> { acked: [seq...], last: { value } }, from the load generator.
 * With `ordered` false (several writers on the same record), versions must still be unique and
 * gapless, and the state must equal the change that happened last. UNDO orders a record's changes by
 * when they happened (occurredAt, then id), not by version: a change committed after a later one is
 * replayed in its place. So under contention the last change is not always the highest version.
 */
export async function verifyRun({ mongoUri, db, projectPublicId, resource, expected, ordered = true }) {
  const connection = await mongoose.createConnection(mongoUri, { serverSelectionTimeoutMS: 10_000 }).asPromise();
  try {
    const d = connection.useDb(db, { useCache: false }).db;
    const project = await d.collection('projects').findOne({ publicId: projectPublicId }, { projection: { _id: 1 } });
    if (!project) throw new Error(`Project ${projectPublicId} not found in ${db}`);
    const events = await d.collection('events').find({ project: project._id, resource }, { projection: { resourceId: 1, version: 1, status: 1, metadata: 1, idempotencyKey: 1, occurredAt: 1 } }).toArray();
    const states = await d.collection('resourcestates').find({ project: project._id, resource }, { projection: { resourceId: 1, version: 1, state: 1 } }).toArray();
    const stateById = new Map(states.map((s) => [s.resourceId, s]));
    const byRecord = new Map();
    for (const e of events) {
      if (!byRecord.has(e.resourceId)) byRecord.set(e.resourceId, []);
      byRecord.get(e.resourceId).push(e);
    }
    const result = { records: expected.size, acknowledged: 0, stored: events.length, lost: 0, duplicates: 0, notCommitted: 0, versionGaps: 0, outOfOrder: 0, wrongState: 0, unexpected: 0, examples: [] };
    const note = (kind, detail) => { if (result.examples.length < 10) result.examples.push(`${kind}: ${detail}`); };
    for (const [id, exp] of expected) {
      const stored = byRecord.get(id) || [];
      byRecord.delete(id);
      result.acknowledged += exp.acked.length;
      const seqs = stored.map((e) => { try { return JSON.parse(e.metadata).seq; } catch { return null; } });
      const counts = new Map();
      for (const s of seqs) counts.set(s, (counts.get(s) || 0) + 1);
      for (const [s, n] of counts) if (n > 1) { result.duplicates += n - 1; note('duplicate', `${id} #${s} stored ${n} times`); }
      for (const s of exp.acked) if (!counts.has(s)) { result.lost += 1; note('lost', `${id} #${s}`); }
      for (const e of stored) if (e.status !== 'COMMITTED') { result.notCommitted += 1; note('not committed', `${id} v${e.version} ${e.status}`); }
      const versions = stored.map((e) => e.version).filter((v) => v != null).sort((a, b) => a - b);
      if (versions.some((v, i) => v !== i + 1)) { result.versionGaps += 1; note('version gap', `${id}: ${versions.slice(0, 12).join(',')}`); }
      if (ordered) {
        const bySeq = [...stored].sort((a, b) => JSON.parse(a.metadata).seq - JSON.parse(b.metadata).seq);
        if (bySeq.some((e, i) => i > 0 && e.version < bySeq[i - 1].version)) { result.outOfOrder += 1; note('out of order', id); }
      }
      const state = stateById.get(id);
      const value = state ? decodePayload(state.state)?.value : undefined;
      const want = ordered ? exp.last?.value : decodeLast(stored, exp);
      if (state?.version !== stored.length || value !== want) { result.wrongState += 1; note('state', `${id}: version ${state?.version}/${stored.length}, value ${value} instead of ${want}`); }
    }
    for (const [id, stored] of byRecord) { result.unexpected += stored.length; note('unexpected', `${id}: ${stored.length} events nobody acknowledged`); }
    result.ok = ['lost', 'duplicates', 'notCommitted', 'versionGaps', 'outOfOrder', 'wrongState'].every((k) => result[k] === 0);
    return result;
  } finally {
    await connection.close();
  }
}

/** The same order UNDO uses to build a record's state (state.service.js, inTimeOrder). */
export const inTimeOrder = (a, b) => a.occurredAt - b.occurredAt || String(a._id).localeCompare(String(b._id));

/** With several writers, the expected state is the committed change that happened last. */
function decodeLast(stored, exp) {
  const top = stored.filter((e) => e.status === 'COMMITTED').sort(inTimeOrder).at(-1);
  if (!top) return undefined;
  const seq = JSON.parse(top.metadata).seq;
  return exp.values.get(seq);
}
