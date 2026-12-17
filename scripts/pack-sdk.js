// Packs the SDK and the two packages it depends on into dist/sdk.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = fileURLToPath(new URL('../dist/sdk', import.meta.url));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const name of ['@undo/shared', '@undo/integration-core', '@undo/sdk']) {
  execFileSync('npm', ['pack', '-w', name, '--pack-destination', out, '--silent'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
}
console.log(`\nInstall in your application with:\n  npm install ${out}/*.tgz`);
