import * as v from '../validators/common.js';
import { reply } from '../utils/route.js';
import { ApiCredential, AuditLog, DetectionRule, Integration, Organization, WebhookDelivery, WebhookEndpoint } from '../models/index.js';
import { accessibleProjects, administeredOrganizations, organizationRole, requireProject } from '../services/access.service.js';
import * as projects from '../services/project.service.js';
import * as team from '../services/team.service.js';
import { audit } from '../services/audit.service.js';
import { saveEndpoint, sendTestWebhook, serializeEndpoint } from '../services/webhook.service.js';
import { scopeCatalog } from '../services/scope.service.js';
import shared from '@undo/shared';
import { badRequest, forbidden, notFound } from '../utils/errors.js';

const { z } = v;
/** The manifest schema's connector.id pattern (docs/protocol/v2/schemas/manifest.schema.json). */
const CONNECTOR_ID = /^[a-z0-9]+(\.[a-z0-9-]+){1,6}$/;
const id = v.idParam;
/** Protocol v2 keys only: connector:register and snapshots:write. */
const connectorScopeList = z.array(z.enum(shared.V2_ONLY_SCOPES)).min(1).max(4).describe('Protocol v2 keys only');
/** The permissions asked for: `scopes` (v1 names) and `connectorScopes` (v2-only names), or none. */
const joinScopes = (b) => (b.scopes || b.connectorScopes ? [...(b.scopes || []), ...(b.connectorScopes || [])] : undefined);
const child = (name) => id.extend({ [name]: z.string().max(64) });
const tag = 'Projects';

const serializeRule = (r) => ({
  id: r.publicId, name: r.name, enabled: r.enabled, metric: r.metric, operation: r.operation, resource: r.resource || null, field: r.field || null,
  threshold: r.threshold, windowSeconds: r.windowSeconds, perActor: r.perActor, severity: r.severity,
});
const serializeIntegration = (i) => ({
  resource: i.resource, label: i.label || i.resource, capabilities: i.capabilities, source: i.source, enabled: i.enabled, lastSyncedAt: i.lastSyncedAt || null,
});
const cleanRule = (body) => ({ ...body, resource: body.resource || undefined, field: body.field || undefined });

async function requireOrganization(auth, orgId, { ownerOnly = false } = {}) {
  const organization = await Organization.findOne({ publicId: orgId, deletedAt: null });
  const role = organization && await organizationRole(auth.user._id, organization._id);
  if (!role) throw notFound('Organization');
  if (ownerOnly && role !== 'owner') throw forbidden('Only the organization owner can do this');
  return { organization, role };
}

export const projectRoutes = [
  {
    method: 'get', path: '/projects', auth: 'user', tag, summary: 'Projects you can access',
    handler: async ({ auth }) => (await accessibleProjects(auth.user._id)).map(({ project, role }) => projects.serializeProject(project, role)),
  },
  {
    method: 'post', path: '/projects', auth: 'user', tag, status: 201, summary: 'Create a project with its first API key',
    description: 'The secret key is returned once, in this response. With `idempotencyKey`, the same request sent again by the same person (for example after `503 WRITE_NOT_CONFIRMED`) returns the project made the first time, with `duplicate: true`, instead of a second project. A secret is never shown twice: if the first key\'s secret was never put in an answer and the key was never used, the key gets a new secret, returned here (the old one, never seen, stops working). Otherwise `credential` is null and `firstKey` says why: `SHOWN_BEFORE` (it was, or may have been, shown in an earlier answer) or `UNAVAILABLE` (the key was revoked or no longer exists); a new key can be made on the API keys page. The same key with any other creation value (name, description, environment, integration type or organization) is refused with 409 `IDEMPOTENCY_KEY_REUSED`.', body: v.projectCreate,
    handler: ({ auth, body, req }) => projects.createProject(auth, body, req),
  },
  {
    method: 'get', path: '/projects/:id', auth: 'user', tag, summary: 'One project with its statistics', params: id,
    handler: async ({ auth, params }) => {
      const { project, role } = await requireProject(auth, params.id, 'project:read');
      const [stats, organization] = await Promise.all([projects.projectStats(project), projects.projectOrganization(project)]);
      return { ...projects.serializeProject(project, role), stats, organization };
    },
  },
  {
    method: 'patch', path: '/projects/:id', auth: 'user', tag, summary: 'Update a project and its settings', params: id, body: v.projectUpdate,
    description: '`requireStepUpForApproval` makes people confirm a code from their authenticator app before approving restores. Changing it needs two-factor authentication on your account (409 `TWO_FACTOR_NOT_ENABLED`) and a confirmation in this session within `STEP_UP_MINUTES` (403 `STEP_UP_REQUIRED`, see `POST /me/two-factor/verify`). While it is on, turning `allowApiApproval` on needs the same.',
    handler: async ({ auth, params, body, req }) => {
      const { project, role } = await requireProject(auth, params.id, 'project:manage');
      return projects.serializeProject(await projects.updateProject(project, body, { auth, req }), role);
    },
  },
  {
    method: 'delete', path: '/projects/:id', auth: 'user', tag, summary: 'Delete a project', params: id,
    description: 'Access ends immediately. Stored history is removed permanently after 30 days.',
    body: z.object({ confirmName: z.string().max(80) }),
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      if (body.confirmName !== project.name) throw badRequest('CONFIRMATION_MISMATCH', 'Type the project name exactly to confirm');
      await projects.deleteProject(project, { auth, req });
    },
  },
  {
    method: 'get', path: '/projects/:id/audit', auth: 'user', tag, summary: 'Administrative activity in a project', params: id, query: z.object(v.paging),
    handler: async ({ auth, params, query }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      const filter = { project: project._id, category: { $ne: 'admin' } };
      const [rows, total] = await Promise.all([
        AuditLog.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(), AuditLog.countDocuments(filter),
      ]);
      return reply(rows.map((r) => ({ action: r.action, actor: r.actor?.label || null, target: r.target || null, details: r.details || null, createdAt: r.createdAt })), { ...query, total });
    },
  },

  // Credentials
  {
    method: 'get', path: '/projects/:id/credentials', auth: 'user', tag: 'Credentials', summary: 'API keys of a project', params: id,
    handler: async ({ auth, params }) => {
      const { project } = await requireProject(auth, params.id, 'credential:manage');
      const rows = (await projects.withInstanceIds(ApiCredential.find({ project: project._id }).sort({ createdAt: -1 }))).map(projects.serializeCredential);
      return reply(rows, scopeCatalog());
    },
  },
  {
    method: 'post', path: '/projects/:id/credentials', auth: 'user', tag: 'Credentials', status: 201, summary: 'Create an API key', params: id,
    description: 'The secret key is returned once, in this response. Without `scopes`, the key can record changes and apply restores (`events:write`, `restores:handle`). Scopes cannot be changed later. A key with `restores:approve`, in a project with `requireStepUpForApproval` on, needs a confirmed authenticator code in this session (403 `STEP_UP_REQUIRED`).\n\n'
      + '`mode` (fixed at creation): `legacy` (the default) makes a v1 key, which works on v1 routes only and can hold v1 scopes only. `single_instance` and `multi_instance` make protocol v2 connector keys, which work on `/api/v2` routes only (v1 routes refuse them with 403 `PROTOCOL_DOWNGRADE_REFUSED`) and may also hold `connector:register` and `snapshots:write`, sent in `connectorScopes` (`scopes` keeps the v1 names only); without either they get `events:write`, `restores:handle`, `connector:register` and `snapshots:write`. '
      + 'A `single_instance` key starts pending and is bound by its first registration, or is bound at once with `bindTo` (a connector instance id), which needs a confirmed authenticator code (403 `STEP_UP_REQUIRED`). `bindTo` with `rekey: true` lets its first registration present a new instance key for that instance, once. A project holds at most 10 usable keys (active and not expired; 409 `TOO_MANY_KEYS`). '
      + 'A `multi_instance` key needs `instanceLimit` (1–100) and `connectorIds`, the connector policy `credentials.allowMultiInstance` (403 `POLICY_VIOLATION`), the plan feature (402 `PLAN_FEATURE_REQUIRED`) and a confirmed authenticator code.',
    body: z.object({
      name: v.trimmed(60), expiresInDays: z.number().int().min(1).max(730).nullish(),
      mode: z.enum(['legacy', 'single_instance', 'multi_instance']).default('legacy'),
      // The frozen v1 list, exactly as before protocol v2. The v2-only scopes travel apart.
      scopes: v.scopeList.optional(),
      connectorScopes: connectorScopeList.optional(),
      bindTo: z.string().regex(/^cin_[a-z0-9]{24}$/, 'A connector instance id').optional(),
      rekey: z.boolean().optional(),
      instanceLimit: z.number().int().min(1).max(100).optional(),
      connectorIds: z.array(z.string().regex(CONNECTOR_ID, 'A reverse-DNS connector id such as org.example.shop')).min(1).max(20).optional(),
    }).superRefine((b, ctx) => {
      if (b.mode === 'legacy') {
        for (const field of ['connectorScopes', 'bindTo', 'rekey', 'instanceLimit', 'connectorIds']) if (b[field] !== undefined) ctx.addIssue({ code: 'custom', path: [field], message: 'Only for protocol v2 keys' });
      }
      if (b.mode === 'single_instance') for (const field of ['instanceLimit', 'connectorIds']) if (b[field] !== undefined) ctx.addIssue({ code: 'custom', path: [field], message: 'Only for multi_instance keys' });
      if (b.mode === 'multi_instance') {
        if (b.instanceLimit === undefined) ctx.addIssue({ code: 'custom', path: ['instanceLimit'], message: 'Required for multi_instance keys' });
        if (!b.connectorIds) ctx.addIssue({ code: 'custom', path: ['connectorIds'], message: 'Required for multi_instance keys' });
      }
    }),
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'credential:manage');
      const expiresAt = body.expiresInDays ? new Date(Date.now() + body.expiresInDays * 86400_000) : undefined;
      if (body.mode === 'legacy') return projects.addCredential(project, { name: body.name, expiresAt, scopes: body.scopes }, { auth, req });
      return projects.addCredential(project, {
        name: body.name, expiresAt, scopes: joinScopes(body), mode: body.mode, bindTo: body.bindTo, rekey: body.rekey, instanceLimit: body.instanceLimit, connectorIds: body.connectorIds,
      }, { auth, req });
    },
  },
  {
    method: 'post', path: '/projects/:id/credentials/rotate', auth: 'user', tag: 'Credentials', status: 201, summary: 'Replace an API key', params: id,
    description: 'Returns a new key once. The old key keeps working for `graceMinutes`; 0 revokes it immediately. The new key keeps the old key\'s scopes, or the narrower list in `scopes`; adding a scope is refused with SCOPE_WIDENING. A replacement with `restores:approve`, in a project with `requireStepUpForApproval` on, needs a confirmed authenticator code in this session (403 `STEP_UP_REQUIRED`). A protocol v2 key lists its v1 scopes in `scopes` and its v2-only scopes in `connectorScopes`; a list left out keeps what the old key holds of that kind, unless `exactScopes: true` makes the lists sent the whole new set (at least one scope, 400 `VALIDATION_ERROR`). An expired key cannot be replaced (409 `CREDENTIAL_EXPIRED`); the replacement keeps the old key\'s expiry. While `graceMinutes` keeps the old key working, both count toward the limit of 10 usable keys (409 `TOO_MANY_KEYS`); with 0 the count does not change. A replacement for a `multi_instance` key, or for a key with an unused rekey, needs a confirmed authenticator code (403 `STEP_UP_REQUIRED`), and a `multi_instance` replacement also needs the connector policy and plan feature.',
    body: z.object({
      // Exactly the pre-protocol-v2 fields and rules, so every v1 validation answer is unchanged.
      credentialId: z.string().max(64), graceMinutes: z.number().int().min(0).max(10080).default(0), scopes: v.scopeList.optional(),
      connectorScopes: connectorScopeList.optional(),
      // Protocol v2 keys: true makes the lists the whole new set, so a kind that is left out is
      // dropped; without it a kind that is left out is kept. Ignored for legacy keys, whose `scopes`
      // list is always the whole set. Any other value is ignored, as an unknown field was before.
      exactScopes: z.unknown().optional().describe('Protocol v2 keys only: true makes `scopes` and `connectorScopes` the whole new set'),
    }),
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'credential:manage');
      return projects.rotateCredential(project, {
        credentialId: body.credentialId, graceMinutes: body.graceMinutes, scopes: body.scopes, connectorScopes: body.connectorScopes, exactScopes: body.exactScopes === true,
      }, { auth, req });
    },
  },
  {
    method: 'delete', path: '/projects/:id/credentials/:credentialId', auth: 'user', tag: 'Credentials', summary: 'Revoke an API key', params: child('credentialId'),
    handler: async ({ auth, params, req }) => {
      const { project } = await requireProject(auth, params.id, 'credential:manage');
      return projects.revokeCredential(project, params.credentialId, { auth, req });
    },
  },

  // Integrations and webhooks
  {
    method: 'get', path: '/projects/:id/integrations', auth: 'user', tag: 'Integrations', summary: 'Restore handlers and webhook of a project', params: id,
    handler: async ({ auth, params }) => {
      const { project } = await requireProject(auth, params.id, 'project:read');
      const [integrations, endpoint] = await Promise.all([
        Integration.find({ project: project._id }).sort({ resource: 1 }).lean(), WebhookEndpoint.findOne({ project: project._id }).lean(),
      ]);
      return { integrationType: project.integrationType, resources: integrations.map(serializeIntegration), webhook: serializeEndpoint(endpoint), lastRestorePollAt: project.connection?.lastRestorePollAt || null };
    },
  },
  {
    method: 'put', path: '/projects/:id/integrations/:resource', auth: 'user', tag: 'Integrations', summary: 'Register or change a restore handler by hand', params: id.extend({ resource: z.string().trim().min(1).max(100) }),
    description: 'Applications that use the SDK register their handlers themselves.',
    body: z.object({ label: v.trimmed(100).optional(), enabled: z.boolean().optional(), recreate: z.boolean().optional() }),
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      const set = { ...(body.label ? { label: body.label } : {}), ...(body.enabled !== undefined ? { enabled: body.enabled } : {}), ...(body.recreate !== undefined ? { 'capabilities.recreate': body.recreate } : {}) };
      const saved = await Integration.findOneAndUpdate(
        { project: project._id, resource: params.resource }, { $set: set, $setOnInsert: { source: 'dashboard' } }, { upsert: true, returnDocument: 'after' },
      );
      await audit({ action: 'integration.saved', auth, project: project._id, target: params.resource, req });
      return serializeIntegration(saved);
    },
  },
  {
    method: 'delete', path: '/projects/:id/integrations/:resource', auth: 'user', tag: 'Integrations', summary: 'Remove a restore handler', params: id.extend({ resource: z.string().max(100) }),
    handler: async ({ auth, params, req }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      const { deletedCount } = await Integration.deleteOne({ project: project._id, resource: params.resource });
      if (!deletedCount) throw notFound('Integration');
      await audit({ action: 'integration.removed', auth, project: project._id, target: params.resource, req });
    },
  },
  {
    method: 'put', path: '/projects/:id/webhook', auth: 'user', tag: 'Integrations', summary: 'Set the webhook URL', params: id,
    description: 'The signing secret is returned once: when the webhook is created, or when `rotateSecret` is true.',
    body: z.object({ url: z.string().trim().max(2000).optional(), enabled: z.boolean().optional(), rotateSecret: z.boolean().default(false) }),
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      const { endpoint, secret } = await saveEndpoint(project, body);
      await audit({ category: body.rotateSecret ? 'security' : 'activity', action: body.rotateSecret ? 'webhook.secret_rotated' : 'webhook.saved', auth, project: project._id, target: endpoint.publicId, req });
      return { webhook: serializeEndpoint(endpoint), secret };
    },
  },
  {
    method: 'post', path: '/projects/:id/webhook/test', auth: 'user', tag: 'Integrations', summary: 'Send a signed test webhook', params: id,
    handler: async ({ auth, params }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      return sendTestWebhook(project);
    },
  },
  {
    method: 'get', path: '/projects/:id/webhook/deliveries', auth: 'user', tag: 'Integrations', summary: 'Webhook delivery log', params: id, query: z.object(v.paging),
    handler: async ({ auth, params, query }) => {
      const { project } = await requireProject(auth, params.id, 'project:read');
      const filter = { project: project._id };
      const [rows, total] = await Promise.all([
        WebhookDelivery.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).populate('recovery', 'publicId').lean(), WebhookDelivery.countDocuments(filter),
      ]);
      return reply(rows.map((d) => ({ id: d.publicId, type: d.type, attempt: d.attempt, ok: d.ok, httpStatus: d.httpStatus || null, durationMs: d.durationMs, error: d.error || null, recoveryId: d.recovery?.publicId || null, createdAt: d.createdAt })), { ...query, total });
    },
  },

  // Detection rules
  {
    method: 'get', path: '/projects/:id/rules', auth: 'user', tag: 'Detection', summary: 'Detection rules of a project', params: id,
    handler: async ({ auth, params }) => {
      const { project } = await requireProject(auth, params.id, 'project:read');
      return (await DetectionRule.find({ project: project._id }).sort({ createdAt: 1 })).map(serializeRule);
    },
  },
  {
    method: 'post', path: '/projects/:id/rules', auth: 'user', tag: 'Detection', status: 201, summary: 'Create a detection rule', params: id, body: v.rule,
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      const created = await projects.createRule(project, cleanRule(body));
      // After the transaction, so a retried transaction never writes it twice.
      await audit({ action: 'rule.created', auth, project: project._id, target: created.publicId, req });
      return serializeRule(created);
    },
  },
  {
    method: 'put', path: '/projects/:id/rules/:ruleId', auth: 'user', tag: 'Detection', summary: 'Change a detection rule', params: child('ruleId'), body: v.rule,
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      const { resource, field, ...rest } = body;
      const updated = await DetectionRule.findOneAndUpdate({ publicId: params.ruleId, project: project._id }, {
        $set: { ...rest, ...(resource ? { resource } : {}), ...(field ? { field } : {}) },
        $unset: { ...(resource ? {} : { resource: '' }), ...(field ? {} : { field: '' }) },
      }, { returnDocument: 'after' });
      if (!updated) throw notFound('Detection rule');
      await audit({ action: 'rule.updated', auth, project: project._id, target: updated.publicId, req });
      return serializeRule(updated);
    },
  },
  {
    method: 'delete', path: '/projects/:id/rules/:ruleId', auth: 'user', tag: 'Detection', summary: 'Delete a detection rule', params: child('ruleId'),
    handler: async ({ auth, params, req }) => {
      const { project } = await requireProject(auth, params.id, 'project:manage');
      const { deletedCount } = await DetectionRule.deleteOne({ publicId: params.ruleId, project: project._id });
      if (!deletedCount) throw notFound('Detection rule');
      await audit({ action: 'rule.deleted', auth, project: project._id, target: params.ruleId, req });
    },
  },

  // Team
  {
    method: 'get', path: '/projects/:id/members', auth: 'user', tag: 'Team', summary: 'People with access to a project', params: id,
    handler: async ({ auth, params }) => {
      const { project, role } = await requireProject(auth, params.id, 'project:read');
      return team.getTeam(project, { includeInvitations: role === 'owner' });
    },
  },
  {
    method: 'post', path: '/projects/:id/members', auth: 'user', tag: 'Team', status: 201, summary: 'Invite someone to a project', params: id,
    body: z.object({ email: v.email, role: z.enum(['owner', 'member', 'viewer']) }),
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'team:manage');
      return team.invite({ auth, organization: await Organization.findById(project.organization), project, ...body, req });
    },
  },
  {
    method: 'patch', path: '/projects/:id/members/:userId', auth: 'user', tag: 'Team', summary: 'Change a member\'s role', params: child('userId'),
    body: z.object({ role: z.enum(['owner', 'member', 'viewer']) }),
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'team:manage');
      await team.changeMemberRole({ auth, project, userId: params.userId, role: body.role, req });
    },
  },
  {
    method: 'delete', path: '/projects/:id/members/:userId', auth: 'user', tag: 'Team', summary: 'Remove a member, or leave a project', params: child('userId'),
    handler: async ({ auth, params, req }) => {
      const leaving = params.userId === auth.user.publicId;
      const { project } = await requireProject(auth, params.id, leaving ? 'project:read' : 'team:manage');
      await team.removeMember({ auth, project, userId: params.userId, req });
    },
  },
  {
    method: 'delete', path: '/projects/:id/invitations/:invitationId', auth: 'user', tag: 'Team', summary: 'Cancel a project invitation', params: child('invitationId'),
    handler: async ({ auth, params }) => {
      const { project } = await requireProject(auth, params.id, 'team:manage');
      await team.cancelInvitation({ project: project._id }, params.invitationId);
    },
  },
  {
    method: 'post', path: '/invitations/accept', auth: 'user', tag: 'Team', summary: 'Accept an invitation',
    body: z.object({ token: z.string().min(20).max(200) }), handler: ({ auth, body, req }) => team.acceptInvitation(auth, body.token, req),
  },

  // Organizations
  {
    method: 'get', path: '/organizations', auth: 'user', tag: 'Team', summary: 'Organizations you own or administer',
    handler: async ({ auth }) => (await administeredOrganizations(auth.user._id)).map((o) => ({ id: o.publicId, name: o.name, role: String(o.owner) === String(auth.user._id) ? 'owner' : 'admin' })),
  },
  {
    method: 'patch', path: '/organizations/:id', auth: 'user', tag: 'Team', summary: 'Rename an organization', params: id, body: z.object({ name: v.trimmed(100) }),
    handler: async ({ auth, params, body }) => {
      const { organization, role } = await requireOrganization(auth, params.id);
      await Organization.updateOne({ _id: organization._id }, { name: body.name });
      return { id: organization.publicId, name: body.name, role };
    },
  },
  {
    method: 'get', path: '/organizations/:id/members', auth: 'user', tag: 'Team', summary: 'Organization administrators', params: id,
    handler: async ({ auth, params }) => team.getOrganizationTeam((await requireOrganization(auth, params.id)).organization),
  },
  {
    method: 'post', path: '/organizations/:id/members', auth: 'user', tag: 'Team', status: 201, summary: 'Invite an organization administrator', params: id, body: z.object({ email: v.email }),
    handler: async ({ auth, params, body, req }) => {
      const { organization } = await requireOrganization(auth, params.id, { ownerOnly: true });
      return team.invite({ auth, organization, email: body.email, role: 'org_admin', req });
    },
  },
  {
    method: 'delete', path: '/organizations/:id/members/:userId', auth: 'user', tag: 'Team', summary: 'Remove an organization administrator', params: child('userId'),
    handler: async ({ auth, params, req }) => {
      const { organization } = await requireOrganization(auth, params.id, { ownerOnly: params.userId !== auth.user.publicId });
      await team.removeOrganizationAdmin({ auth, organization, userId: params.userId, req });
    },
  },
  {
    method: 'delete', path: '/organizations/:id/invitations/:invitationId', auth: 'user', tag: 'Team', summary: 'Cancel an administrator invitation', params: child('invitationId'),
    handler: async ({ auth, params }) => {
      const { organization } = await requireOrganization(auth, params.id, { ownerOnly: true });
      await team.cancelInvitation({ organization: organization._id, role: 'org_admin' }, params.invitationId);
    },
  },
];

export { requireOrganization };
