// Plan limits under simultaneous requests: counting and creating happen in one transaction,
// so parallel requests can never go past the limit. Emails and audit entries follow the commit.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, EmailMessage, Invitation, Project, ProjectMember } from '../../apps/api/src/models/index.js';
import { createAccount, createProject, startApi, uniqueEmail } from './harness.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });

const rule = (i) => ({ name: `Rule ${i}`, operation: 'DELETE', threshold: 5 + i, windowSeconds: 60 });

describe('plan limits under simultaneous requests', () => {
  it('creates exactly up to the detection-rule limit, however many requests arrive at once', async () => {
    const account = await createAccount(api, { plan: 'pro' }); // 10 rules
    const project = await createProject(account);
    const before = (await account.get(`/projects/${project.id}/rules`).expect(200)).body.data.length;
    expect(before).toBe(2); // the two default rules
    const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => account.post(`/projects/${project.id}/rules`, rule(i))));
    const created = responses.filter((r) => r.status === 201);
    const refused = responses.filter((r) => r.status !== 201);
    expect(created).toHaveLength(8);
    expect(refused).toHaveLength(12);
    for (const r of refused) {
      expect(r.status).toBe(402);
      expect(r.body.error.code).toBe('PLAN_LIMIT_REACHED');
    }
    expect((await account.get(`/projects/${project.id}/rules`).expect(200)).body.data).toHaveLength(10);
    const projectId = (await Project.findOne({ publicId: project.id }))._id;
    const audited = await AuditLog.countDocuments({ action: 'rule.created', project: projectId });
    expect(audited).toBe(8);
  }, 60_000);

  it('invites exactly up to the member limit at once, and emails only the invitations that were created', async () => {
    const account = await createAccount(api, { plan: 'pro' }); // 5 members per project
    const project = await createProject(account);
    // The plan counts members and open invitations; the owner is not counted.
    const room = 5 - await ProjectMember.countDocuments({ project: (await Project.findOne({ publicId: project.id }))._id });
    expect(room).toBeGreaterThan(0);
    const emails = Array.from({ length: 10 }, () => uniqueEmail('invitee'));
    const responses = await Promise.all(emails.map((email) => account.post(`/projects/${project.id}/members`, { email, role: 'viewer' })));
    const accepted = emails.filter((_, i) => responses[i].status === 201);
    const refused = responses.filter((r) => r.status !== 201);
    expect(accepted).toHaveLength(room);
    for (const r of refused) {
      expect(r.status).toBe(402);
      expect(r.body.error.code).toBe('PLAN_LIMIT_REACHED');
    }
    const projectId = (await Project.findOne({ publicId: project.id }))._id;
    expect(await Invitation.countDocuments({ project: projectId })).toBe(room);
    for (const [i, email] of emails.entries()) {
      expect(await EmailMessage.countDocuments({ to: email }), email).toBe(responses[i].status === 201 ? 1 : 0);
    }
    expect(await AuditLog.countDocuments({ action: 'team.invited', project: projectId })).toBe(room);
  }, 60_000);

  it('still lets an invitation be sent again to the same address without counting it twice', async () => {
    const account = await createAccount(api, { plan: 'pro' });
    const project = await createProject(account);
    const email = uniqueEmail('again');
    await account.post(`/projects/${project.id}/members`, { email, role: 'viewer' }).expect(201);
    await account.post(`/projects/${project.id}/members`, { email, role: 'member' }).expect(201);
    const projectId = (await Project.findOne({ publicId: project.id }))._id;
    expect(await Invitation.countDocuments({ project: projectId, email })).toBe(1);
  });
});
