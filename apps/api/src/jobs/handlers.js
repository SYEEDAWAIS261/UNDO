import { createWriteStream } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import mongoose from 'mongoose';
import shared from '@undo/shared';
import { isFieldPrivate, labelMatchesPrivateValue, lockIfOverLimit, markPrivate } from '../services/history-view.js';
import * as models from '../models/index.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { decodePayload, encodePayload } from '../utils/payload.js';
import { enqueue } from './queue.js';
import { evaluateProject } from '../services/detection.service.js';
import { deliverEmail, resumeHeldEmail } from '../services/email.service.js';
import { notify } from '../services/notification.service.js';
import { expireRequests, runFollowUp } from '../services/recovery.service.js';
import { monthlyEvents, organizationPlan } from '../services/usage.service.js';
import { deliverRestore } from '../services/webhook.service.js';

const BATCH = 1000;

/** Warns the organization once per month at 80 percent and once at 100 percent. */
async function checkUsage({ organization: id }) {
  const organization = await models.Organization.findOne({ _id: id, deletedAt: null });
  if (!organization) return;
  const plan = await organizationPlan(organization._id);
  const limit = plan.limits.monthlyEvents;
  if (!limit) return;
  const { events } = await monthlyEvents(organization._id);
  const level = events >= limit ? 100 : events >= limit * 0.8 ? 80 : 0;
  if (!level) return;
  // The audit entry doubles as the "already warned" marker. It is written after the warning: a
  // marker that is saved but not confirmed (or a stop in between) never leaves it unsent, and the
  // warning's own dedupe key keeps a second run from repeating it.
  const target = `${organization.publicId}:${new Date().toISOString().slice(0, 7)}:${level}`;
  if (await models.AuditLog.exists({ category: 'activity', action: 'usage.warning', target })) return;
  await notify({
    users: [organization.owner], type: 'usage.warning',
    title: level === 100 ? 'Monthly event limit reached' : 'You have used 80% of your monthly events',
    body: level === 100
      ? `New changes are not recorded until next month or until you change your plan (${limit.toLocaleString('en-US')} events).`
      : `${events.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} events on the ${plan.name} plan.`,
    link: '/app/billing', dedupeKey: `usage.warning:${target}`,
  });
  await models.AuditLog.create({ category: 'activity', action: 'usage.warning', target, organization: organization._id, actor: { label: 'system' } });
}

/** Safety net for a process that stopped between confirming a change and asking for a check. */
async function sweepDetection() {
  const recent = await models.Project.find({ deletedAt: null, 'connection.lastEventAt': { $gt: new Date(Date.now() - 24 * 3600_000) } }).distinct('_id');
  for (const id of recent) {
    await enqueue('detection.evaluate', { project: String(id) }, { dedupeKey: `detect:${id}`, releaseKeyOnStart: true });
  }
}

/**
 * Removes newly excluded fields from the stored current state of every record of a project, and
 * hides the labels that show a value of a field the project excludes or ever excluded.
 * While this job is queued or running, labels of unknown origin are hidden and label search is
 * off (history-view.js), so nothing shows before it finishes.
 */
async function scrubExcluded({ project: id }) {
  const project = await models.Project.findById(id).lean();
  if (!project) return;
  const entries = [...new Set([...(project.settings.excludedFields || []), ...(project.settings.historicalExcludedFields || [])])];
  for await (const doc of models.ResourceState.find({ project: id }).lean().cursor()) {
    const { value, redacted } = shared.redact(decodePayload(doc.state), project.settings.excludedFields);
    if (redacted.length) {
      // The version in the filter protects a change confirmed at the same moment. The job queued
      // by the next settings change, or the next confirmed change, cleans such a record.
      await models.ResourceState.updateOne({ _id: doc._id, version: doc.version }, { $set: { state: encodePayload(value) }, $addToSet: { redactedFields: { $each: redacted } } });
      // The record held private data, whatever happens to the state above. Marked without a
      // version check, so labels of unknown origin stay hidden even when every event has expired.
      const marks = markPrivate(redacted);
      if (marks) {
        await models.ResourceState.updateOne({ _id: doc._id }, marks);
        await lockIfOverLimit({ project: doc.project, resource: doc.resource, resourceId: doc.resourceId });
      }
    }
    if (doc.labelHidden || !entries.length) continue;
    const key = { project: doc.project, resource: doc.resource, resourceId: doc.resourceId };
    const labelled = await models.Event.find({ ...key, resourceLabel: { $exists: true } }).select('resourceLabel resourceLabelField').lean();
    const privacy = { recordPaths: [], entries, locked: false };
    const fromField = labelled.some((e) => e.resourceLabelField && isFieldPrivate(e.resourceLabelField, privacy));
    const unknown = labelled.filter((e) => !e.resourceLabelField).map((e) => e.resourceLabel);
    if (fromField || (unknown.length && await labelMatchesPrivateValue(key, unknown, privacy))) {
      await models.ResourceState.updateOne({ _id: doc._id }, { $set: { labelHidden: true } });
    }
  }
}

async function archive(project, events) {
  const dir = path.join(env.ARCHIVE_DIR, project.publicId);
  await mkdir(dir, { recursive: true });
  const name = `${events[0].occurredAt.toISOString().slice(0, 10)}-${events[0].publicId}.ndjson.gz`;
  const lines = Readable.from(events.map((e) => `${JSON.stringify({ ...e, payload: decodePayload(e.payload) })}\n`));
  // Written under a temporary name first: a file with the final name is always complete.
  await pipeline(lines, createGzip(), createWriteStream(path.join(dir, `${name}.part`), { mode: 0o600 }));
  await rename(path.join(dir, `${name}.part`), path.join(dir, name));
}

/**
 * Removes events past each project's retention period, archiving them first when ARCHIVE_DIR is
 * set. Events that an unfinished restore depends on are kept until it ends.
 */
async function sweepRetention() {
  for await (const project of models.Project.find({ deletedAt: null }).cursor()) {
    const cutoff = new Date(Date.now() - project.settings.retentionDays * 86400_000);
    const inUse = await models.RecoveryRequest.find({ project: project._id, status: { $in: ['PENDING_APPROVAL', 'QUEUED', 'EXECUTING'] } }).distinct('event');
    for (;;) {
      const expired = await models.Event.find({ project: project._id, occurredAt: { $lt: cutoff }, _id: { $nin: inUse } }).sort({ occurredAt: 1 }).limit(BATCH).lean();
      if (!expired.length) break;
      if (env.ARCHIVE_DIR) await archive(project, expired);
      await models.Event.deleteMany({ _id: { $in: expired.map((e) => e._id) } });
      logger.info({ project: project.publicId, count: expired.length }, 'Removed expired events');
    }
  }
  await purgeDeletedProjects();
}

async function purgeDeletedProjects() {
  const due = await models.Project.find({ purgeAfter: { $lt: new Date() } }).limit(50);
  for (const project of due) {
    for (const model of Object.values(mongoose.models)) {
      if (model.modelName !== 'AuditLog' && model.schema.path('project')) await model.deleteMany({ project: project._id });
    }
    await models.Project.deleteOne({ _id: project._id });
    logger.info({ project: project.publicId }, 'Purged deleted project');
  }
}

export const handlers = {
  'detection.evaluate': evaluateProject,
  'detection.sweep': sweepDetection,
  'privacy.scrub': scrubExcluded,
  'email.send': ({ id }, context) => deliverEmail(id, context),
  'webhook.restore': deliverRestore,
  'usage.check': checkUsage,
  'retention.sweep': sweepRetention,
  'recovery.expire': expireRequests,
  'recovery.followUp': runFollowUp,
  'email.resume': () => resumeHeldEmail(),
};

export const schedule = [
  { type: 'retention.sweep', everyMs: 6 * 3600_000 },
  { type: 'recovery.expire', everyMs: 5 * 60_000 },
  { type: 'detection.sweep', everyMs: 5 * 60_000 },
  { type: 'email.resume', everyMs: 15 * 60_000 },
];
