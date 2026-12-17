// Creates .env from .env.example with freshly generated secrets. Never overwrites an existing file.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const target = fileURLToPath(new URL('../.env', import.meta.url));
const example = fileURLToPath(new URL('../.env.example', import.meta.url));

if (!existsSync(target)) {
  const content = readFileSync(example, 'utf8')
    .replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${randomBytes(48).toString('base64url')}`)
    .replace(/^ENCRYPTION_KEY=.*$/m, `ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`);
  writeFileSync(target, content, { mode: 0o600 });
  console.log('Created .env with new random secrets.');
} else if (process.argv.includes('--verbose') || process.env.npm_lifecycle_event === 'setup') {
  console.log('.env already exists. Nothing was changed.');
}
