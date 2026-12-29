import shared from '@undo/shared';
import { ApiCredential, Nonce, Project } from '../models/index.js';
import { SecretError, decryptSecret } from '../utils/crypto.js';
import { AppError, forbidden, unauthorized } from '../utils/errors.js';
import { logger } from '../config/logger.js';
import { audit } from './audit.service.js';
import { recordApiRequest } from './usage.service.js';
import { markSeen } from './connection.service.js';
import { BOOKKEEPING_WRITE, NONCE_WRITE } from '../config/database.js';

const { HEADERS, MAX_CLOCK_SKEW_SECONDS, isTimestampFresh, verifyRequestSignature } = shared;

/**
 * Verifies a signed request. The project always comes from the credential, never from anything
 * the caller sends, so a key cannot be used against another project.
 *
 * The nonce is stored only after the signature is valid. Otherwise anyone could fill the nonce
 * collection or burn a nonce belonging to a real request.
 */
export async function authenticateCredential(req) {
  const publicKey = req.headers[HEADERS.key];
  const timestamp = req.headers[HEADERS.timestamp];
  const nonce = req.headers[HEADERS.nonce];
  const signature = req.headers[HEADERS.signature];
  if (!timestamp || !nonce || !signature) throw unauthorized('Signature headers are missing', 'SIGNATURE_REQUIRED');
  if (!/^[\w-]{16,64}$/.test(nonce)) throw unauthorized('The nonce must be 16 to 64 letters, digits, "_" or "-"', 'INVALID_NONCE');
  if (!isTimestampFresh(timestamp)) {
    throw unauthorized(`The timestamp is more than ${MAX_CLOCK_SKEW_SECONDS} seconds off. Check the server clock`, 'TIMESTAMP_OUT_OF_RANGE');
  }

  const credential = await ApiCredential.findOne({ publicKey }).select('+secretEncrypted');
  if (!credential) throw unauthorized('The API key is not valid', 'INVALID_CREDENTIALS');
  let secret;
  try {
    secret = decryptSecret(credential.secretEncrypted, credential.publicId);
  } catch (error) {
    if (!(error instanceof SecretError)) throw error;
    // A configuration fault on UNDO's side, such as a removed encryption key. Not the caller's fault.
    logger.error({ credential: credential.publicId, code: error.code }, `Stored API secret cannot be read: ${error.message}. Add the missing key to ENCRYPTION_PREVIOUS_KEYS`);
    throw new AppError(503, 'SECRET_UNAVAILABLE', 'This API key cannot be checked at the moment. Try again later');
  }
  const valid = verifyRequestSignature({
    secret,
    method: req.method, path: req.originalUrl, timestamp, nonce, body: req.rawBody ?? '', signature,
  });
  if (!valid) {
    await audit({ category: 'security', action: 'credential.invalid_signature', actor: { credential: credential._id }, project: credential.project, req });
    throw unauthorized('The signature is not valid', 'INVALID_SIGNATURE');
  }
  // Reported only after a valid signature, so an outsider cannot probe the state of a key.
  if (credential.status === 'revoked') throw unauthorized('This API key was revoked', 'CREDENTIAL_REVOKED');
  if (credential.expiresAt && credential.expiresAt <= new Date()) throw unauthorized('This API key has expired', 'CREDENTIAL_EXPIRED');

  try {
    // Written with the driver: Mongoose's create() passes w but drops wtimeoutMS, which would leave
    // this write waiting for a majority with no limit at all.
    await Nonce.collection.insertOne(
      { credential: credential._id, nonce, expiresAt: new Date(Date.now() + 2 * MAX_CLOCK_SKEW_SECONDS * 1000) },
      { writeConcern: NONCE_WRITE },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
    await audit({ category: 'security', action: 'credential.replay_rejected', actor: { credential: credential._id }, project: credential.project, req });
    throw unauthorized('This request was already used', 'REPLAY_DETECTED');
  }

  const project = await Project.findOne({ _id: credential.project, deletedAt: null });
  if (!project) throw unauthorized('The project for this key no longer exists', 'PROJECT_DELETED');
  if (project.status === 'suspended') throw forbidden('This project is suspended. Contact support', 'PROJECT_SUSPENDED');

  // Usage tracking must not slow down or fail a capture.
  // The restore worker asks for work every few seconds; counting that would hide real usage.
  const isPoll = req.path === '/integrations/restores/claim';
  Promise.all([
    ApiCredential.updateOne({ _id: credential._id }, { $set: { lastUsedAt: new Date() }, $inc: { useCount: isPoll ? 0 : 1 } }, { writeConcern: BOOKKEEPING_WRITE }),
    isPoll ? null : recordApiRequest(project),
    markSeen(project),
  ]).catch((err) => logger.warn({ err }, 'Could not record API key usage'));

  return { type: 'credential', credential, project };
}
