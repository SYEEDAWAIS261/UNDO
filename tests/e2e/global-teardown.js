import { readFileSync, rmSync } from 'node:fs';
import { PID_FILE } from './global-setup.js';

export default async function teardown() {
  for (const pid of JSON.parse(readFileSync(PID_FILE, 'utf8'))) {
    try { process.kill(-pid, 'SIGTERM'); } catch { /* already stopped */ }
  }
  rmSync(PID_FILE, { force: true });
}
