import { forbidden, unauthorized } from '../utils/errors.js';
import { authenticateUser } from '../services/session.service.js';
import { authenticateCredential } from '../services/signature.service.js';
import shared from '@undo/shared';

/**
 * Sets `req.auth`:
 *   { type: 'user', user, session }  a person, from a bearer access token
 *   { type: 'credential', credential, project }  an application, from a signed request
 */
export const authenticate = (level) => async (req, _res, next) => {
  if (level === 'public') { next(); return; }
  const signed = Boolean(req.headers[shared.HEADERS.key]);

  if (signed) {
    if (level !== 'credential' && level !== 'user-or-credential') {
      throw forbidden('This endpoint needs a signed-in user. API keys cannot use it');
    }
    req.auth = await authenticateCredential(req);
  } else {
    if (level === 'credential') throw unauthorized('This endpoint needs a signed API request', 'SIGNATURE_REQUIRED');
    req.auth = await authenticateUser(req.headers.authorization);
    if (level === 'admin' && req.auth.user.platformRole !== 'admin') throw forbidden();
  }
  next();
};
