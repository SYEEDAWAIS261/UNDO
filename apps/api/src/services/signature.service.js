import shared from '@undo/shared';
import { ApiCredential, ConnectorInstance, Nonce, Project } from '../models/index.js';
import { SecretError, decryptSecret } from '../utils/crypto.js';
import { AppError, forbidden, unauthorized } from '../utils/errors.js';
import { logger } from '../config/logger.js';
import { audit } from './audit.service.js';
import { recordApiRequest } from './usage.service.js';
import { markSeen } from './connection.service.js';
import { BOOKKEEPING_WRITE, NONCE_WRITE } from '../config/database.js';

const { HEADERS, MAX_CLOCK_SKEW_SECONDS, isTimestampFresh, verifyRequestSignature, verifyRequestSignatureV2 } = shared;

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
      { credential: credential._id, nonce, expiresAt: nonceExpiry(timestamp) },
      { writeConcern: NONCE_WRITE },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
    await audit({ category: 'security', action: 'credential.replay_rejected', actor: { credential: credential._id }, project: credential.project, req });
    throw unauthorized('This request was already used', 'REPLAY_DETECTED');
  }
  // D28: a protocol v2 key never authenticates on a v1 route, read or write. Reported only after a
  // valid signature, like the states above.
  if (credential.mode) throw forbidden('This API key is for protocol v2 routes only', 'PROTOCOL_DOWNGRADE_REFUSED');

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

/*
 * Protocol v2 (docs/protocol/v2/01 section 2, 07 section 2). Checks in this order:
 *   1. headers present, nonce format, timestamp freshness, protocol and instance-line form
 *   2. credential lookup and the v2 HMAC over the raw bytes (before any JSON parsing)
 *   3. revoked or expired key, reported only after a valid signature
 *   4. nonce stored, unique per (credential, nonce), majority write
 *   5. project, then the key's mode: a legacy key is refused on every v2 route
 *   6. on routes other than registration: the instance, which must be active and in the key's set
 * The project always comes from the key, and the instance from the signed header.
 */
/**
 * When a used nonce may be forgotten: only after its request can no longer pass the timestamp check.
 * A timestamp is accepted while the whole seconds of now are at most MAX_CLOCK_SKEW_SECONDS past it,
 * that is until (timestamp + skew + 1) seconds, so the nonce is kept at least that long, and never
 * less than twice the clock window from now (07 section 2). Expiry is only ever late, never early.
 */
export function nonceExpiry(timestamp, nowMs = Date.now()) {
  const acceptedUntilMs = (Number(timestamp) + MAX_CLOCK_SKEW_SECONDS + 1) * 1000;
  return new Date(Math.max(nowMs + 2 * MAX_CLOCK_SKEW_SECONDS * 1000, acceptedUntilMs + MAX_CLOCK_SKEW_SECONDS * 1000));
}

export const SUPPORTED_PROTOCOLS = Object.freeze(['2.0']);
const INSTANCE_KEY = /^[A-Za-z0-9_-]{22,64}$/;
const INSTANCE_LINE = /^cin_[a-z0-9]{24}$/;

function instanceLine(header, form) {
  if (form === 'register') {
    const match = /^register:(.*)$/s.exec(header);
    if (!match || !INSTANCE_KEY.test(match[1])) throw new AppError(400, 'INSTANCE_FORM_INVALID', 'The x-undo-instance header must be register:<instanceKey> on this route');
    return { instanceKey: match[1] };
  }
  if (!INSTANCE_LINE.test(header)) throw new AppError(400, 'INSTANCE_FORM_INVALID', 'The x-undo-instance header must be a connector instance id (cin_...) on this route');
  return { instanceId: header };
}

export async function authenticateCredentialV2(req, { instanceForm }) {
  const publicKey = req.headers[HEADERS.key];
  const timestamp = req.headers[HEADERS.timestamp];
  const nonce = req.headers[HEADERS.nonce];
  const signature = req.headers[HEADERS.signature];
  const protocol = req.headers[HEADERS.protocol];
  const instanceHeader = req.headers[HEADERS.instance];
  if (!publicKey || !timestamp || !nonce || !signature || !protocol || !instanceHeader) {
    throw unauthorized('Signature headers are missing. Protocol v2 also signs x-undo-protocol and x-undo-instance', 'SIGNATURE_REQUIRED');
  }
  if (!/^[\w-]{16,64}$/.test(nonce)) throw unauthorized('The nonce must be 16 to 64 letters, digits, "_" or "-"', 'INVALID_NONCE');
  if (!isTimestampFresh(timestamp)) {
    throw unauthorized(`The timestamp is more than ${MAX_CLOCK_SKEW_SECONDS} seconds off. Check the server clock`, 'TIMESTAMP_OUT_OF_RANGE');
  }
  if (!SUPPORTED_PROTOCOLS.includes(protocol)) throw new AppError(400, 'PROTOCOL_UNSUPPORTED', 'This protocol version is not supported', { supported: [...SUPPORTED_PROTOCOLS] });
  const line = instanceLine(instanceHeader, instanceForm);

  const credential = await ApiCredential.findOne({ publicKey }).select('+secretEncrypted');
  if (!credential) throw unauthorized('The API key is not valid', 'INVALID_CREDENTIALS');
  let secret;
  try {
    secret = decryptSecret(credential.secretEncrypted, credential.publicId);
  } catch (error) {
    if (!(error instanceof SecretError)) throw error;
    logger.error({ credential: credential.publicId, code: error.code }, `Stored API secret cannot be read: ${error.message}. Add the missing key to ENCRYPTION_PREVIOUS_KEYS`);
    throw new AppError(503, 'SECRET_UNAVAILABLE', 'This API key cannot be checked at the moment. Try again later');
  }
  // The raw bytes as received: the body has not been parsed yet.
  const valid = verifyRequestSignatureV2({
    secret, method: req.method, path: req.originalUrl, timestamp, nonce, protocol, instance: instanceHeader, body: req.rawBody ?? '', signature,
  });
  if (!valid) {
    await audit({ category: 'security', action: 'credential.invalid_signature', actor: { credential: credential._id }, project: credential.project, req });
    throw unauthorized('The signature is not valid', 'INVALID_SIGNATURE');
  }
  if (credential.status === 'revoked') throw unauthorized('This API key was revoked', 'CREDENTIAL_REVOKED');
  if (credential.expiresAt && credential.expiresAt <= new Date()) throw unauthorized('This API key has expired', 'CREDENTIAL_EXPIRED');

  try {
    await Nonce.collection.insertOne(
      { credential: credential._id, nonce, expiresAt: nonceExpiry(timestamp) },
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
  if (!credential.mode) throw forbidden('This API key cannot be used for this request', 'CREDENTIAL_MODE_NOT_ALLOWED');

  let instance = null;
  if (line.instanceId) {
    instance = await instanceForCredential(project, credential, line.instanceId);
    // The version chosen at registration is pinned to the instance (01 section 3).
    if (instance.protocol !== protocol) throw new AppError(400, 'PROTOCOL_UNSUPPORTED', 'This protocol version is not the one this instance registered with', { supported: [instance.protocol] });
  }

  // Awaited, unlike v1, so that this request's own usage write cannot conflict with the transaction a
  // registration then runs on the same key document. Other requests with the same key can still make
  // it retry, which is safe.
  await Promise.all([
    ApiCredential.updateOne({ _id: credential._id }, { $set: { lastUsedAt: new Date() }, $inc: { useCount: 1 } }, { writeConcern: BOOKKEEPING_WRITE }),
    recordApiRequest(project),
  ]).catch((err) => logger.warn({ err }, 'Could not record API key usage'));

  return { type: 'credential', protocol, credential, project, instance, instanceKey: line.instanceKey ?? null };
}

/**
 * The instance named by the signed header, for this key. An instance of another project is
 * reported as unknown, so its existence is not revealed.
 */
export async function instanceForCredential(project, credential, instanceId) {
  const instance = await ConnectorInstance.findOne({ publicId: instanceId, project: project._id });
  if (!instance) throw new AppError(404, 'INSTANCE_UNKNOWN', 'This connector instance is not known');
  if (instance.status === 'revoked') throw forbidden('This connector instance was revoked', 'INSTANCE_REVOKED');
  if (!(credential.instances || []).some((id) => id.equals(instance._id))) {
    throw forbidden('This API key cannot act for this connector instance', 'INSTANCE_MISMATCH');
  }
  return instance;
}

