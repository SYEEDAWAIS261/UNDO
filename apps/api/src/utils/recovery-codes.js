import crypto from 'node:crypto';

/*
 * One-time recovery codes for two-factor authentication.
 *
 * 16 characters from Crockford's base32 alphabet (32 symbols, no I, L, O or U), each drawn with
 * crypto.randomInt: 16 × 5 = 80 bits. Shown once as XXXX-XXXX-XXXX-XXXX and stored only as a
 * SHA-256 hash bound to the user, so the encryption key is never involved.
 *
 * Reading a typed code: case, spaces and dashes do not matter, and O, I and L are read as 0, 1 and 1.
 * Those three letters never occur in a generated code, so this only maps a mistyped character to the
 * one it was meant to be: two different codes can never read the same. Anything else outside the
 * alphabet (U, other letters, punctuation, non-ASCII characters) makes the input invalid.
 */

export const RECOVERY_CODE_COUNT = 10;
export const RECOVERY_CODE_LENGTH = 16;
export const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const READ_AS = { O: '0', I: '1', L: '1' };

export function generateRecoveryCode() {
  let code = '';
  for (let i = 0; i < RECOVERY_CODE_LENGTH; i += 1) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return code;
}

/** As people see it: four groups of four. */
export const formatRecoveryCode = (code) => code.match(/.{4}/g).join('-');

/** Distinct codes, formatted for display. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const codes = new Set();
  while (codes.size < count) codes.add(generateRecoveryCode());
  return [...codes].map(formatRecoveryCode);
}

/** The canonical form of a typed code, or null when it cannot be a recovery code. */
export function normalizeRecoveryCode(text) {
  if (typeof text !== 'string' || text.length > 40 || /[^0-9A-Za-z\s-]/.test(text)) return null;
  const compact = text.replace(/[\s-]/g, '').toUpperCase();
  if (compact.length !== RECOVERY_CODE_LENGTH) return null;
  let canonical = '';
  for (const char of compact) {
    const read = READ_AS[char] ?? char;
    if (!ALPHABET.includes(read)) return null;
    canonical += read;
  }
  return canonical;
}

/** Bound to the user: the same code for another user has another hash. */
export const hashRecoveryCode = (userPublicId, canonical) => crypto.createHash('sha256')
  .update(`undo-recovery-code\n${userPublicId}\n${canonical}`)
  .digest('hex');
