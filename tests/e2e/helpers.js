import { createRequire } from 'node:module';
import { expect } from '@playwright/test';
import mongoose from 'mongoose';
import { databaseUri } from './global-setup.js';

const { Undo } = createRequire(import.meta.url)('@undo/sdk');
export const API = 'http://localhost:4200/api/v1';
export const PASSWORD = 'Correct-horse-42';
let counter = 0;
export const newEmail = (name) => { counter += 1; return `${name}-${Date.now()}-${counter}@example.com`; };

export async function call(path, { token, method = 'POST', body } = {}) {
  const res = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${json.error.message}`);
  return json.data;
}

export async function linkFromOutbox(to) {
  const [message] = await call(`/dev/outbox?to=${encodeURIComponent(to)}`, { method: 'GET' });
  return /http\S+token=\S+/.exec(message.text)[0];
}

export async function withDatabase(work) {
  const db = await mongoose.createConnection(databaseUri('undo_e2e')).asPromise();
  try { return await work(db); } finally { await db.close(); }
}

export async function createUser(name, { verified = true, admin = false, plan } = {}) {
  const email = newEmail(name.split(' ')[0].toLowerCase());
  await call('/auth/register', { body: { name, email, password: PASSWORD, confirmPassword: PASSWORD, acceptTerms: true } });
  if (verified) await call('/auth/verify-email', { body: { token: (await linkFromOutbox(email)).split('token=')[1] } });
  if (admin) await withDatabase((db) => db.collection('users').updateOne({ email }, { $set: { platformRole: 'admin' } }));
  const { accessToken: token } = await call('/auth/login', { body: { email, password: PASSWORD } });
  const [organization] = await call('/organizations', { method: 'GET', token });
  if (plan) await call('/billing/plan', { token, body: { organizationId: organization.id, planKey: plan } });
  return { name, email, token, organization };
}

export async function createProject(user, body = {}) {
  const { project, credential } = await call('/projects', { token: user.token, body: { name: 'Shop', environment: 'development', ...body } });
  const undo = new Undo({ projectId: project.id, publicKey: credential.publicKey, secretKey: credential.secretKey, baseUrl: API });
  return { ...project, undo };
}

export async function signIn(page, { email }, password = PASSWORD) {
  await page.goto('/login');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/app');
}

/** Collects anything that should never appear while a person uses the app. */
export function watch(page, { allow = [] } = {}) {
  const problems = [];
  const ok = (text) => allow.some((a) => a.test(text));
  page.on('pageerror', (e) => problems.push(`exception: ${e.message}`));
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/Failed to load resource/.test(m.text())) problems.push(`console: ${m.text()}`); });
  page.on('response', (r) => { const text = `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`; if (r.status() >= 400 && !ok(text)) problems.push(text); });
  return problems;
}

export const toast = (page, text) => expect(page.locator('.toast-zone').getByText(text).first()).toBeVisible();
