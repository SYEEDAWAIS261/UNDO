import * as v from '../validators/common.js';
import { requireProject } from '../services/access.service.js';
import * as connectors from '../services/connector.service.js';
import { requireFreshStepUp } from '../services/two-factor.service.js';
import { countRegistration, REGISTRATION_LIMITS } from '../middleware/limits.js';

const { z } = v;

/*
 * Protocol v2 connector routes, mounted under /api/v2 by mountV2Routes (utils/route.js). Bodies are
 * read raw, the v2 signature is checked over those bytes, and only then is the body parsed strictly.
 */
export const connectorV2Routes = [
  {
    method: 'post', path: '/connectors/register', auth: 'connector-v2', instanceForm: 'register', scopes: ['connector:register'],
    afterAuth: countRegistration,
    tag: 'Connectors (protocol v2)', summary: 'Register or re-register a connector instance',
    description: 'Signed with protocol v2 and the bootstrap instance line `x-undo-instance: register:<instanceKey>`, which must equal `instanceKey` in the body. '
      + 'Body: `{protocol: {supported: ["2.0"]}, instanceKey, manifest}`; the manifest follows docs/protocol/v2/schemas/manifest.schema.json. '
      + 'Idempotent per (project, instanceKey): a retry or a re-registration returns the same `instanceId`. The same instance key with another `connector.id` is refused with 409 `INSTANCE_KEY_CONFLICT`. '
      + 'A pending single_instance key is bound by its first registration; any other key, or a racing second registration, is refused with 403 `INSTANCE_MISMATCH`. '
      + 'Returns the granted capabilities per resource (declared ∩ project policy), their digests, every downgrade with its reason, and the policy revision. Every assurance is `declared` until conformance testing exists. '
      + 'Errors: 400 `INSTANCE_FORM_INVALID`, `INSTANCE_KEY_MISMATCH`, `PROTOCOL_UNSUPPORTED`, `VALIDATION_ERROR` and the JSON input codes (`INVALID_JSON`, `DUPLICATE_KEY`, `LONE_SURROGATE`, `INVALID_NUMBER`, `NUMBER_OUT_OF_RANGE`, `FORBIDDEN_KEY`, `TOO_DEEP`); '
      + '401 `PROJECT_DELETED`; 403 `CREDENTIAL_MODE_NOT_ALLOWED` (a legacy key), `INSTANCE_MISMATCH`, `INSTANCE_REVOKED`, `INSTANCE_LIMIT_REACHED`, `POLICY_VIOLATION`, `INSUFFICIENT_SCOPE`, `PROJECT_SUSPENDED`; 409 `INSTANCE_KEY_CONFLICT`; 422 `MANIFEST_INVALID` with the JSON pointer of the failure; '
      + `429 \`RATE_LIMITED\` after ${REGISTRATION_LIMITS.perInstanceKey} registrations of one instance key with one API key, or ${REGISTRATION_LIMITS.perKey} with one API key, within ${REGISTRATION_LIMITS.windowMinutes} minutes. `
      + 'A project deleted (401 `PROJECT_DELETED`) or suspended (403 `PROJECT_SUSPENDED`) gets no registration; a new instance is refused even when that happens while its registration runs.',
    handler: ({ auth, body, req }) => connectors.register(auth, body, req),
  },
  {
    method: 'post', path: '/connectors/:instanceId/heartbeat', auth: 'connector-v2', instanceForm: 'instance', scopes: [],
    tag: 'Connectors (protocol v2)', summary: 'Report that the instance is running',
    description: 'Send every `policy.heartbeatSeconds` (from the registration response; default 60). Signed with protocol v2 and `x-undo-instance: cin_…`, which must equal `:instanceId` (403 `INSTANCE_MISMATCH`). '
      + 'Body (docs/protocol/v2/schemas/heartbeat.schema.json): `manifestDigest` (the value of the last registration, echoed unchanged), `status` (`ok` or `degraded`), and optionally `queue: {pendingEvents, oldestPendingSeconds}`, `lastEventAt`, `errors` (counts by error code) and `codes` (status codes). Codes, counts and times only: anything else is refused with 400 `VALIDATION_ERROR` and the JSON pointer of the first failure. '
      + 'Needs no scope beyond holding the instance: it changes nothing but health. Returns the derived `health`, the granted `manifestDigest` (a different one means the instance is `drifted` until it registers again), the `policyRevision` and the current `heartbeatSeconds`. `recorded` is false when a later heartbeat was already stored. '
      + 'Errors: 400 `INSTANCE_FORM_INVALID`, `VALIDATION_ERROR` and the JSON input codes; 403 `INSTANCE_MISMATCH`, `INSTANCE_REVOKED`, `CREDENTIAL_MODE_NOT_ALLOWED`; 404 `INSTANCE_UNKNOWN`.',
    handler: ({ auth, params, body }) => connectors.recordHeartbeat(auth, params.instanceId, body),
  },
  {
    method: 'get', path: '/connectors/self', auth: 'connector-v2', instanceForm: 'instance', scopes: [],
    tag: 'Connectors (protocol v2)', summary: 'The calling instance and its current grants',
    description: 'Signed with protocol v2 and `x-undo-instance: cin_…`. The instance must be active and held by the key: otherwise 404 `INSTANCE_UNKNOWN`, 403 `INSTANCE_REVOKED` or 403 `INSTANCE_MISMATCH`.',
    handler: ({ auth }) => connectors.instanceGrants(auth.instance),
  },
];

const id = v.idParam;
const instanceParam = id.extend({ instanceId: z.string().regex(/^cin_[a-z0-9]{24}$/, 'A connector instance id') });
const policyBody = z.object({
  restore: z.object({
    maxLevel: z.enum(['unsupported', 'checked_write', 'atomic_cas']).optional(),
    allowCheckedWrite: z.boolean().optional(), allowRecreate: z.boolean().optional(), autoRetry: z.boolean().optional(),
  }).strict().optional(),
  capture: z.object({ allowedModes: z.array(z.enum(['full', 'after_only', 'id_only'])).min(1).max(3).transform((l) => [...new Set(l)]).optional() }).strict().optional(),
  credentials: z.object({ allowMultiInstance: z.boolean().optional() }).strict().optional(),
  groups: z.object({ allowCrossInstance: z.boolean().optional() }).strict().optional(),
  heartbeatSeconds: z.number().int().min(10).max(3600).optional(),
}).strict();

/** Dashboard routes (v1 router, signed-in users). Tagged Integrations: they show capabilities, never history. */
export const connectorRoutes = [
  {
    method: 'get', path: '/projects/:id/connectors', auth: 'user', tag: 'Integrations', summary: 'Connector instances of a project, with their grants and health', params: id,
    query: z.object({ page: z.coerce.number().int().min(1).max(1000).default(1), limit: z.coerce.number().int().min(1).max(connectors.INSTANCE_PAGE_LIMIT).default(50) }),
    description: 'Newest first, `limit` per page (at most 100). Each instance has its derived `health`: `healthy`, `degraded` (reported by its last heartbeat), `stale` (more than 3 heartbeat intervals without one), `drifted` (its last heartbeat echoed another manifest digest than the one granted), `no_credential` (no active key holds it), `revoked`, or `unknown` (no heartbeat yet). '
      + '`health` at the top counts every instance of the project by state; `total` counts them all. Also returns the connector policy.',
    handler: async ({ auth, params, query }) => {
      const { project } = await requireProject(auth, params.id, 'project:read');
      return { ...(await connectors.listInstances(project, query)), policy: connectors.serializePolicy(project) };
    },
  },
  {
    method: 'post', path: '/projects/:id/connectors/:instanceId/revoke', auth: 'user', tag: 'Integrations', summary: 'Revoke a connector instance', params: instanceParam,
    description: 'Removes the instance from every API key. Its instance key is then refused with 403 `INSTANCE_REVOKED` until it is restored. Owners only.',
    handler: async ({ auth, params, req }) => {
      const { project } = await requireProject(auth, params.id, 'credential:manage');
      return connectors.setInstanceStatus(project, params.instanceId, 'revoked', { auth, req });
    },
  },
  {
    method: 'post', path: '/projects/:id/connectors/:instanceId/restore', auth: 'user', tag: 'Integrations', summary: 'Restore a revoked connector instance', params: instanceParam,
    description: 'Accepts the instance key again. No API key holds the instance afterwards: create one with `bindTo`. Owners only, with a confirmed authenticator code (403 `STEP_UP_REQUIRED`).',
    handler: async ({ auth, params, req }) => {
      const { project } = await requireProject(auth, params.id, 'credential:manage');
      await requireFreshStepUp(auth);
      return connectors.setInstanceStatus(project, params.instanceId, 'active', { auth, req });
    },
  },
  {
    method: 'patch', path: '/projects/:id/connector-policy', auth: 'user', tag: 'Integrations', summary: 'Change the connector policy', params: id, body: policyBody,
    description: 'Every change raises the policy revision. Grants of an older revision are refused from then on, and every instance, revoked ones included, is recomputed under the new revision, each in its own transaction, after the change is saved. A grant not yet recomputed is never used: it is refused or recomputed first. Owners only. '
      + 'Turning on `credentials.allowMultiInstance` also needs a confirmed authenticator code (403 `STEP_UP_REQUIRED`).',
    handler: async ({ auth, params, body, req }) => {
      const { project } = await requireProject(auth, params.id, 'credential:manage');
      if (body.credentials?.allowMultiInstance === true) await requireFreshStepUp(auth);
      return connectors.updatePolicy(project, body, { auth, req });
    },
  },
];
