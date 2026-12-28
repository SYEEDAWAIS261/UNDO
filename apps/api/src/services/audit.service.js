import { AuditLog } from '../models/index.js';
import { logger } from '../config/logger.js';

/** The document of an audit entry, for writing it inside the transaction of the change it records. */
export function auditEntry({ category = 'activity', action, auth, actor, project, organization, target, details, req }) {
  const who = actor || (auth?.type === 'user'
    ? { user: auth.user._id, label: auth.user.email }
    : auth && { credential: auth.credential._id, label: auth.credential.name });
  return { category, action, actor: who, project, organization, target, details, ip: req?.ip, requestId: req?.id };
}

/**
 * Writes an audit entry. `details` may hold identifiers and setting names, never customer record
 * values or secrets. A failed audit write is logged but does not undo the action it describes.
 * Returns true when the entry was stored, false when it was not. It never throws.
 *
 * Where an entry must exist exactly when its change does, write auditEntry(...) in the change's
 * own transaction instead: a change confirmed late then still has its entry, and only one.
 */
export async function audit(input) {
  try {
    await AuditLog.create(auditEntry(input));
    return true;
  } catch (err) {
    logger.error({ err, action: input.action }, 'Could not write audit log entry');
    return false;
  }
}
