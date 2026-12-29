import { Project } from '../models/index.js';
import { projectOwnerIds } from './access.service.js';
import { notify } from './notification.service.js';
import { BOOKKEEPING_WRITE } from '../config/database.js';

const CONNECTED_WITHIN_MS = 24 * 3600_000;

/** waiting: no signed request yet. connected: one in the last 24 hours. idle: older than that. */
export function connectionStatus(project) {
  const seen = project.connection?.lastSeenAt;
  if (!seen) return 'waiting';
  return Date.now() - new Date(seen).getTime() < CONNECTED_WITHIN_MS ? 'connected' : 'idle';
}

export async function markSeen(project, extra = {}) {
  const now = new Date();
  const set = Object.fromEntries(Object.keys(extra).map((k) => [`connection.${k}`, now]));
  if (!project.connection?.firstSeenAt) {
    const first = await Project.updateOne(
      { _id: project._id, 'connection.firstSeenAt': null },
      { $set: { 'connection.firstSeenAt': now, 'connection.lastSeenAt': now, ...set } },
    );
    if (first.modifiedCount) {
      await notify({
        users: await projectOwnerIds(project), project, type: 'project.connection',
        title: `${project.name} is connected`, body: 'UNDO received its first signed request from your application.',
        link: `/app/projects/${project.publicId}`,
      });
      return;
    }
  }
  // Bookkeeping (config/database.js); the first-seen write above, which sends a notice, stays majority.
  await Project.updateOne({ _id: project._id }, { $set: { 'connection.lastSeenAt': now, ...set } }, { writeConcern: BOOKKEEPING_WRITE });
}
