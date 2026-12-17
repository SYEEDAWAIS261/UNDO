import { Organization, OrganizationMember, Project, ProjectMember } from '../models/index.js';
import { forbidden, notFound } from '../utils/errors.js';

/** What each project role may do. A role includes everything listed below it. */
const RANK = { viewer: 1, member: 2, owner: 3 };
const REQUIRED_ROLE = {
  'project:read': 'viewer',
  'event:read': 'viewer',
  'event:settle': 'member',
  'recovery:request': 'member',
  'incident:manage': 'member',
  'project:manage': 'owner',
  'credential:manage': 'owner',
  'team:manage': 'owner',
};

export const can = (role, permission) => (RANK[role] || 0) >= RANK[REQUIRED_ROLE[permission]];

export async function organizationRole(userId, organizationId) {
  const owned = await Organization.exists({ _id: organizationId, owner: userId, deletedAt: null });
  if (owned) return 'owner';
  return (await OrganizationMember.exists({ organization: organizationId, user: userId })) ? 'admin' : null;
}

/** Organizations the user owns or administers. */
export async function administeredOrganizations(userId) {
  const memberships = await OrganizationMember.find({ user: userId }).distinct('organization');
  return Organization.find({ deletedAt: null, $or: [{ owner: userId }, { _id: { $in: memberships } }] }).sort({ createdAt: 1 });
}

/** Organization owners and administrators act as owner on every project of the organization. */
export async function projectRole(userId, project) {
  if (await organizationRole(userId, project.organization)) return 'owner';
  return (await ProjectMember.findOne({ project: project._id, user: userId }).lean())?.role || null;
}

/** Every live project the user can see, with their role in each. */
export async function accessibleProjects(userId) {
  const [orgs, memberships] = await Promise.all([
    administeredOrganizations(userId), ProjectMember.find({ user: userId }).lean(),
  ]);
  const orgIds = new Set(orgs.map((o) => String(o._id)));
  const roles = new Map(memberships.map((m) => [String(m.project), m.role]));
  const projects = await Project.find({
    deletedAt: null, $or: [{ organization: { $in: [...orgIds] } }, { _id: { $in: [...roles.keys()] } }],
  }).sort({ createdAt: -1 });
  return projects.map((project) => ({
    project, role: orgIds.has(String(project.organization)) ? 'owner' : roles.get(String(project._id)),
  }));
}

/**
 * Loads a project by its public id and checks a permission. This is the only way handlers obtain
 * a project, which is what keeps tenants apart. Someone else's project is reported as not found.
 */
export async function requireProject(auth, projectPublicId, permission) {
  if (auth.type === 'credential') {
    if (projectPublicId && projectPublicId !== auth.project.publicId) throw notFound('Project');
    return { project: auth.project, role: null };
  }
  const project = await Project.findOne({ publicId: projectPublicId, deletedAt: null });
  const role = project && await projectRole(auth.user._id, project);
  if (!role) throw notFound('Project');
  if (!can(role, permission)) throw forbidden('Your role in this project does not allow this');
  return { project, role };
}

/**
 * Loads a project-owned document by public id and checks access to its project. A credential can
 * only match documents of its own project, because the filter includes it.
 */
export async function requireOwned(auth, Model, id, permission, label) {
  const scope = auth.type === 'credential' ? { project: auth.project._id } : {};
  const doc = await Model.findOne({ publicId: id, ...scope });
  if (!doc) throw notFound(label);
  if (auth.type === 'credential') return { doc, project: auth.project, role: null };
  const project = await Project.findOne({ _id: doc.project, deletedAt: null });
  const role = project && await projectRole(auth.user._id, project);
  if (!role) throw notFound(label);
  if (!can(role, permission)) throw forbidden('Your role in this project does not allow this');
  return { doc, project, role };
}

/** Project filter for list endpoints: one project when given, otherwise everything visible. */
export async function projectScope(auth, projectPublicId) {
  if (auth.type === 'credential') {
    return { ids: [auth.project._id], byId: new Map([[String(auth.project._id), { project: auth.project, role: null }]]) };
  }
  const list = projectPublicId
    ? [await requireProject(auth, projectPublicId, 'project:read')]
    : await accessibleProjects(auth.user._id);
  return { ids: list.map((p) => p.project._id), byId: new Map(list.map((p) => [String(p.project._id), p])) };
}

/** People who should hear about a project: organization owner, administrators and project owners. */
export async function projectOwnerIds(project) {
  const [org, admins, owners] = await Promise.all([
    Organization.findById(project.organization).lean(),
    OrganizationMember.find({ organization: project.organization }).distinct('user'),
    ProjectMember.find({ project: project._id, role: 'owner' }).distinct('user'),
  ]);
  return [...new Set([org?.owner, ...admins, ...owners].filter(Boolean).map(String))];
}
