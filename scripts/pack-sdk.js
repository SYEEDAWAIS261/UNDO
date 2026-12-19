// Packs the SDK and the two packages it depends on into dist/sdk.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = fileURLToPath(new URL('../dist/sdk', import.meta.url));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
if (!process.env.npm_execpath) throw new Error('Start this with "npm run pack:sdk"');
for (const name of ['@undo/shared', '@undo/integration-core', '@undo/sdk']) {
  // npm's own script is run with Node.js, because on Windows "npm" is a batch file that needs a shell,
  // and a shell splits paths that contain spaces.
  execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '-w', name, '--pack-destination', out, '--silent'], { cwd: root, stdio: 'inherit' });
}
console.log(`\nInstall in your application with:\n  npm install ${readdirSync(out).map((f) => `"${path.join(out, f)}"`).join(' ')}`);
