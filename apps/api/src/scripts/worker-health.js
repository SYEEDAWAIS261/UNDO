// Health check of a job worker, for its container:
//   node apps/api/src/scripts/worker-health.js
// Exits 0 when a worker on this host reported in during the last 90 seconds, 1 otherwise. A worker
// whose process is blocked or cut off from the database stops reporting. A single job that hangs does
// not stop the reports: overdue jobs show in the admin console.
// It prints one line, never a connection string or a secret.
import os from 'node:os';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { WorkerHeartbeat } from '../models/index.js';
import { WORKER_STALE_MS } from '../jobs/queue.js';

let healthy = false;
try {
  await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const last = await WorkerHeartbeat.findOne({ host: os.hostname() }).sort({ seenAt: -1 }).lean();
  const age = last ? Date.now() - last.seenAt.getTime() : null;
  healthy = age !== null && age <= WORKER_STALE_MS;
  console.log(last ? `Worker last reported ${Math.round(age / 1000)} s ago${healthy ? '' : ': too long'}` : 'No worker has reported on this host');
} catch (error) {
  console.log(`Health check failed: ${error.name}`);
} finally {
  await mongoose.disconnect().catch(() => {});
}
process.exit(healthy ? 0 : 1);
