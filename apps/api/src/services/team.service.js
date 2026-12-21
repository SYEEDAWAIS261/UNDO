import { Invitation, Organization, OrganizationMember, Project, ProjectMember, User } from '../models/index.js';
import { env } from '../config/env.js';
import { inTransaction } from '../config/database.js';
import { hashToken, newToken } from '../utils/crypto.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { audit } from './audit.service.js';
import { sendEmail } from './email.service.js';
import { notify } from './notification.service.js';
import { listMembers } from './project.service.js';
import { assertPlanLimit } from './usage.service.js';

const INVITE_DAYS = 7;
const ROLE_LABEL = { org_admin: 'organization administrator', owner: 'owner', member: 'member', viewer: 'viewer' };
const person = (u) => ({ id: u.publicId, name: u.name, email: u.email });

const serializeInvitation = (i) => ({ id: i.publicId, email: i.email, role: i.role, expiresAt: i.expiresAt, createdAt: i.createdAt });

/** Everyone with access to a project, including people who have it through the organization. */
export async function getTeam(project, { includeInvitations }) {
  const [organization, admins, members, invitations] = await Promise.all([
    Organization.findById(project.organization).populate('owner'),
    OrganizationMember.find({ organization: project.organization }).populate('user'),
    listMembers(project),
    includeInvitations ? Invitation.find({ project: project._id, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 }) : [],
  ]);
  return {
    members: [
      { ...person(organization.owner), role: 'owner', via: 'organization_owner' },
      ...admins.filter((a) => a.user).map((a) => ({ ...person(a.user), role: 'owner', via: 'organization_admin' })),
      ...members.filter((m) => m.user).map((m) => ({ ...person(m.user), role: m.role, via: 'project' })),
    ],
    invitations: invitations.map(serializeInvitation),
  };
}

export async function getOrganizationTeam(organization) {
  const [owner, admins, invitations] = await Promise.all([
    User.findById(organization.owner),
    OrganizationMember.find({ organization: organization._id }).populate('user'),
    Invitation.find({ organization: organization._id, role: 'org_admin', expiresAt: { $gt: new Date() } }),
  ]);
  return {
    members: [{ ...person(owner), role: 'owner' }, ...admins.filter((a) => a.user).map((a) => ({ ...person(a.user), role: 'admin' }))],
    invitations: invitations.map(serializeInvitation),
  };
}

export async function invite({ auth, organization, project, email, role, req }) {
  const existing = await User.findOne({ email, status: 'active' });
  if (existing) {
    const already = project
      ? await ProjectMember.exists({ project: project._id, user: existing._id })
      : await OrganizationMember.exists({ organization: organization._id, user: existing._id });
    if (already || String(organization.owner) === String(existing._id)) throw conflict('ALREADY_MEMBER', 'This person already has access');
  }
  const pending = { organization: organization._id, project: project?._id ?? null, email };
  const token = newToken();
  // Counting and creating happen in one transaction. Raising the project's revision makes simultaneous
  // invitations conflict, so MongoDB retries all but one and each retry sees the others. The email,
  // notification and audit entry below run only after the commit, so a retry never sends them twice.
  const invitation = await inTransaction(async (session) => {
    if (project) {
      await Project.updateOne({ _id: project._id }, { $inc: { revision: 1 } }, { session });
      // One after the other: operations of one transaction must not run in parallel.
      const members = await ProjectMember.countDocuments({ project: project._id }).session(session);
      const invited = await Invitation.countDocuments({ project: project._id, expiresAt: { $gt: new Date() }, email: { $ne: email } }).session(session);
      await assertPlanLimit(organization._id, 'membersPerProject', members + invited, 'invited members per project');
    }
    await Invitation.deleteMany(pending, { session });
    const [created] = await Invitation.create([{
      ...pending, project: project?._id, role, invitedBy: auth.user._id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + INVITE_DAYS * 86400_000),
    }], { session });
    return created;
  });
  const place = project ? `the project "${project.name}"` : `the organization "${organization.name}"`;
  const path = `/invitations?token=${token}`;
  const { queued } = await sendEmail({
    to: email, subject: `${auth.user.name} invited you to ${project?.name || organization.name} on UNDO`,
    text: `Hello,\n\n${auth.user.name} invited you to join ${place} on UNDO as ${ROLE_LABEL[role]}.\n\nAccept the invitation:\n${env.APP_URL}${path}\n\nThe link works for ${INVITE_DAYS} days and only for an account with this email address.`,
  });
  if (existing) {
    await notify({ users: [existing._id], project, type: 'team.invited', email: false, title: `${auth.user.name} invited you to ${project?.name || organization.name}`, body: 'Open the link in the invitation email to accept.' });
  }
  await audit({ action: 'team.invited', auth, project: project?._id, organization: organization._id, details: { role }, req });
  return { ...serializeInvitation(invitation), emailStatus: queued ? 'queued' : 'not_sent' };
}

export async function acceptInvitation(auth, token, req) {
  const invitation = await Invitation.findOne({ tokenHash: hashToken(token), expiresAt: { $gt: new Date() } });
  if (!invitation) throw badRequest('INVALID_TOKEN', 'This invitation is not valid or has expired. Ask for a new one');
  if (invitation.email !== auth.user.email) throw forbidden(`This invitation is for another email address. Sign in with ${maskEmail(invitation.email)}`, 'WRONG_ACCOUNT');
  // The invitation arrived at this address, which is what verification proves.
  if (!auth.user.emailVerifiedAt) await User.updateOne({ _id: auth.user._id }, { emailVerifiedAt: new Date() });

  let project = null;
  if (invitation.project) {
    project = await Project.findOne({ _id: invitation.project, deletedAt: null });
    if (!project) throw notFound('Project');
    await ProjectMember.updateOne({ project: project._id, user: auth.user._id }, { $set: { role: invitation.role } }, { upsert: true });
  } else {
    await OrganizationMember.updateOne({ organization: invitation.organization, user: auth.user._id }, { $set: { role: 'admin' } }, { upsert: true });
  }
  await Invitation.deleteOne({ _id: invitation._id });
  await audit({ action: 'team.joined', auth, project: project?._id, organization: invitation.organization, details: { role: invitation.role }, req });
  return { projectId: project?.publicId || null };
}

const maskEmail = (email) => email.replace(/^(.).*(@.*)$/, '$1***$2');

export async function cancelInvitation(scope, id) {
  const result = await Invitation.deleteOne({ publicId: id, ...scope });
  if (!result.deletedCount) throw notFound('Invitation');
}

export async function changeMemberRole({ auth, project, userId, role, req }) {
  const user = await User.findOne({ publicId: userId });
  const member = user && await ProjectMember.findOneAndUpdate({ project: project._id, user: user._id }, { role });
  if (!member) throw notFound('Project member');
  await audit({ action: 'team.role_changed', auth, project: project._id, target: userId, details: { role }, req });
}

export async function removeMember({ auth, project, userId, req }) {
  const user = await User.findOne({ publicId: userId });
  const result = user && await ProjectMember.deleteOne({ project: project._id, user: user._id });
  if (!result?.deletedCount) throw notFound('Project member');
  await audit({ action: 'team.removed', auth, project: project._id, target: userId, req });
}

export async function removeOrganizationAdmin({ auth, organization, userId, req }) {
  const user = await User.findOne({ publicId: userId });
  const result = user && await OrganizationMember.deleteOne({ organization: organization._id, user: user._id });
  if (!result?.deletedCount) throw notFound('Organization administrator');
  await audit({ action: 'team.removed', auth, organization: organization._id, target: userId, req });
}
