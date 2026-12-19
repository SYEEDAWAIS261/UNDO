import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';

const root = path.resolve(import.meta.dirname, '../..');
export const PID_FILE = path.join(tmpdir(), 'undo-e2e-pids.json');
const mongo = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true';
export const databaseUri = (name) => { const uri = new URL(mongo); uri.pathname = `/${name}`; return uri.toString(); };

async function waitFor(url, label) {
  for (let i = 0; i < 120; i += 1) {
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await new Promise((r) => { setTimeout(r, 250); });
  }
  throw new Error(`${label} did not start`);
}

export default async function setup() {
  for (const name of ['undo_e2e', 'undo_e2e_store']) {
    const connection = await mongoose.createConnection(databaseUri(name)).asPromise();
    await connection.dropDatabase();
    await connection.close();
  }
  const env = {
    ...process.env, NODE_ENV: 'development', PORT: '4200', MONGODB_URI: databaseUri('undo_e2e'), APP_URL: 'http://localhost:5273',
    JWT_SECRET: 'e2e-secret-that-is-long-enough-for-validation', ENCRYPTION_KEY: '22'.repeat(32), SMTP_URL: '', LOG_LEVEL: 'warn',
    ALLOW_PRIVATE_WEBHOOKS: 'true', RATE_LIMIT_AUTH_PER_15_MIN: '10000', API_PROXY_TARGET: 'http://localhost:4200',
  };
  const run = (command, args, cwd) => spawn(command, args, { cwd, env, stdio: process.env.E2E_DEBUG ? 'inherit' : 'ignore', detached: process.platform !== 'win32' });
  // The production build is what gets tested.
  const web = path.join(root, 'apps/web');
  const vite = path.join(root, 'node_modules/vite/bin/vite.js');
  execFileSync('node', [vite, 'build'], { cwd: web, stdio: process.env.E2E_DEBUG ? 'inherit' : 'ignore' });
  const processes = [
    run('node', ['src/server.js'], path.join(root, 'apps/api')),
    run('node', [vite, 'preview', '--port', '5273'], web),
  ];
  writeFileSync(PID_FILE, JSON.stringify(processes.map((p) => p.pid)));
  await Promise.all([waitFor('http://localhost:4200/health/ready', 'The API'), waitFor('http://localhost:5273', 'The web app')]);
}
