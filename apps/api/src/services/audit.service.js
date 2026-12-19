import { AuditLog } from '../models/index.js';
import { logger } from '../config/logger.js';

/**
 * Writes an audit entry. `details` may hold identifiers and setting names, never customer record
 * values or secrets. A failed audit write is logged but does not undo the action it describes.
 * Returns true when the entry was stored, false when it was not. It never throws.
 */
export async function audit({ category = 'activity', action, auth, actor, project, organization, target, details, req }) {
  const who = actor || (auth?.type === 'user'
    ? { user: auth.user._id, label: auth.user.email }
    : auth && { credential: auth.credential._id, label: auth.credential.name });
  try {
    await AuditLog.create({ category, action, actor: who, project, organization, target, details, ip: req?.ip, requestId: req?.id });
    return true;
  } catch (err) {
    logger.error({ err, action }, 'Could not write audit log entry');
    return false;
  }
}
