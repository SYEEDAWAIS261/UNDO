import { z } from 'zod';
import { NOTIFICATION_TYPES } from '../models/index.js';
import shared from '@undo/shared';

const trimmed = (max) => z.string().trim().min(1, 'is required').max(max);

export const email = z.string().trim().toLowerCase().max(254).pipe(z.email('Enter a valid email address'));
export const personName = trimmed(100);

/** bcrypt reads at most 72 bytes, so longer passwords are refused instead of silently cut. */
export const password = z.string()
  .min(10, 'Use at least 10 characters')
  .refine((p) => Buffer.byteLength(p) <= 72, 'Use at most 72 bytes')
  .refine((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p), 'Include a lowercase letter, an uppercase letter and a number');

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');
const csv = (item) => z.string().transform((s) => s.split(',').filter(Boolean)).pipe(z.array(item).min(1).max(20));
const date = z.iso.datetime({ offset: true }).or(z.iso.date()).transform((v) => new Date(v));
/** A date without a time includes the whole day. */
const endDate = z.iso.datetime({ offset: true }).or(z.iso.date()).transform((v) => new Date(v.length === 10 ? `${v}T23:59:59.999Z` : v));

export const idParam = z.object({ id: z.string().max(64) });
export const paging = { page: z.coerce.number().int().min(1).max(1000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) };
export const projectIdQuery = z.string().max(64).optional();
export const range = { from: date.optional(), to: endDate.optional() };

const resource = trimmed(100);
const resourceId = trimmed(200);
const field = trimmed(512);
const record = z.record(z.string(), z.unknown());
const actor = z.object({ id: trimmed(200), type: z.string().max(40).default('user'), name: z.string().max(200).optional() });

export const resourceParams = z.object({ resource, resourceId });
/** A client's key for one request, sent again unchanged when the request is retried. */
export const idempotencyKey = z.string().min(8).max(200).optional();

export const captureEvent = z.object({
  resource, resourceId,
  resourceLabel: z.string().trim().min(1).max(200).optional(),
  /** The field the label comes from. Lets UNDO hide the label wherever that field is private. */
  resourceLabelField: z.string().trim().min(1).max(200).refine((f) => shared.isSafePath(f), 'must be a field path such as "name"').optional(),
  operation: z.enum(['CREATE', 'UPDATE', 'DELETE', 'BULK_UPDATE', 'BULK_DELETE']),
  before: record.optional(),
  after: record.optional(),
  actor: actor.optional(),
  status: z.enum(['PENDING', 'COMMITTED']).default('PENDING'),
  occurredAt: z.iso.datetime({ offset: true }).transform((v) => new Date(v)).refine((d) => d.getTime() < Date.now() + 5 * 60_000, 'cannot be in the future').optional(),
  idempotencyKey: z.string().min(8).max(200).optional(),
  requestId: z.string().max(200).optional(),
  bulkId: z.string().max(100).optional(),
  metadata: record.refine((m) => JSON.stringify(m).length <= 4096, 'must be smaller than 4 KB').optional(),
  redactedFields: z.array(field).max(500).optional(),
}).superRefine((e, ctx) => {
  const need = (key) => { if (!e[key]) ctx.addIssue({ code: 'custom', path: [key], message: `is required for ${e.operation}` }); };
  if (e.operation === 'CREATE') need('after');
  else need('before');
  if (e.operation.endsWith('UPDATE')) need('after');
});

export const captureBatch = z.object({ events: z.array(captureEvent).min(1).max(500) });

export const eventQuery = {
  projectId: projectIdQuery,
  resource: resource.optional(), resourceId: resourceId.optional(),
  operation: csv(z.enum(['CREATE', 'UPDATE', 'DELETE', 'BULK_UPDATE', 'BULK_DELETE', 'RESTORE'])).optional(),
  status: z.enum(['PENDING', 'COMMITTED', 'FAILED', 'CANCELLED']).optional(),
  actor: z.string().max(200).optional(), field: field.optional(), bulkId: z.string().max(100).optional(),
  q: z.string().trim().max(200).optional(), ...range,
};
export const eventList = z.object({
  ...eventQuery, limit: paging.limit, cursor: z.string().max(200).optional(),
  sort: z.enum(['asc', 'desc']).default('desc'), include: z.enum(['changes']).optional(),
});

const restoreChoice = {
  eventId: trimmed(64),
  mode: z.enum(['fields', 'record']).default('fields'),
  target: z.enum(['before', 'after']).default('before'),
  fields: z.array(field).min(1, 'Select at least one field').max(500).optional(),
};
export const recoveryPreview = z.object(restoreChoice);
export const recoveryCreate = z.object({
  ...restoreChoice,
  expectedVersion: z.number().int().min(0),
  acknowledgeNewerChanges: z.boolean().default(false),
  reason: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().min(8).max(200).optional(),
});

const environment = z.enum(['development', 'staging', 'production']);
const integrationType = z.enum(['sdk', 'webhook']);
export const projectCreate = z.object({
  name: trimmed(80), description: z.string().trim().max(500).default(''), environment, integrationType: integrationType.default('sdk'),
  organizationId: z.string().max(64).optional(),
  idempotencyKey,
});
/** A key's scopes: at least one, only known names. Repeats are dropped and the order is made canonical. */
export const scopeList = z.array(z.enum(shared.SCOPES)).min(1, 'Choose at least one permission').max(shared.SCOPES.length * 2)
  .transform((list) => shared.SCOPES.filter((s) => list.includes(s)));

export const projectUpdate = z.object({
  name: trimmed(80), description: z.string().trim().max(500), environment, integrationType,
  retentionDays: z.number().int().min(1).max(3650),
  excludedFields: z.array(trimmed(200)).max(200),
  approval: z.enum(['owner', 'member', 'two_person']),
  allowApiApproval: z.boolean(),
  requireStepUpForApproval: z.boolean(),
}).partial();

export const rule = z.object({
  name: trimmed(120), enabled: z.boolean().default(true),
  metric: z.enum(['count', 'percentage']).default('count'),
  operation: z.enum(['CREATE', 'UPDATE', 'DELETE', 'ANY']),
  resource: resource.nullish(), field: field.nullish(),
  threshold: z.number().int().min(1).max(1_000_000),
  windowSeconds: z.number().int().min(10).max(86400),
  perActor: z.boolean().default(false),
  severity: z.enum(['low', 'medium', 'high', 'critical']).default('high'),
}).refine((r) => r.metric !== 'percentage' || r.threshold < 100, { path: ['threshold'], message: 'must be below 100 for a percentage rule' });

export const incidentCreate = z.object({
  title: trimmed(200), description: z.string().trim().max(2000).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  resource: resource.optional(), actor: actor.optional(), idempotencyKey: z.string().min(8).max(200).optional(),
});

export const notificationPreferences = z.partialRecord(z.enum(NOTIFICATION_TYPES), z.object({ inApp: z.boolean(), email: z.boolean() }));

export { z, trimmed, flag, csv };
