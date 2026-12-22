// SDK release (Phase 1, F): the package exactly as it would be published, installed into an empty
// project, runs the whole lifecycle against a real API: sign in, project and keys, capture, history,
// restore approval, applying it, and removal. Also: what the release build refuses.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, PASSWORD, startApi } from './harness.js';
import { buildRelease } from '../../scripts/build-sdk-release.js';
import { checkPackage, SECRET_PATTERNS, tarballFiles } from '../../scripts/check-sdk-package.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NAME = '@undo/sdk';
const npm = (args, cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

let api;
let build;
let work;
beforeAll(async () => {
  if (!process.env.npm_execpath) throw new Error('Run the tests through npm (npm run test:api or npx vitest)');
  work = mkdtempSync(path.join(os.tmpdir(), 'undo-sdk-release-'));
  build = buildRelease({ name: NAME, out: path.join(work, 'release') });
  api = await startApi();
}, 120_000);
afterAll(async () => {
  await api?.stop();
  rmSync(work, { recursive: true, force: true });
});

describe('the release package', () => {
  it('holds only the SDK and its bundled internal packages, under the release version', () => {
    expect(build.version).toBe(readFileSync(path.join(ROOT, 'packages/sdk-node/src/version.js'), 'utf8').match(/SDK_VERSION = '([^']+)'/)[1]);
    expect(tarballFiles(build.tarball)).toEqual(build.check.files);
    expect(build.check.files).toEqual(expect.arrayContaining(['package.json', 'README.md', 'lib/index.js', 'lib/index.mjs', 'lib/vendor/shared/signing.js', 'lib/vendor/integration-core/registry.js']));
    expect(build.check.files.every((f) => /^(package\.json|README\.md|lib\/.+\.m?js)$/.test(f))).toBe(true);
    const manifest = JSON.parse(readFileSync(path.join(build.dir, 'package.json'), 'utf8'));
    expect(manifest).toMatchObject({ name: NAME, license: 'UNLICENSED', engines: { node: '>=18' }, publishConfig: { access: 'public' } });
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.scripts).toBeUndefined();
    for (const file of build.check.files.filter((f) => f.endsWith('.js'))) expect(readFileSync(path.join(build.dir, file), 'utf8')).not.toMatch(/require\(['"]@undo\//);
  });

  it('runs the whole lifecycle from an empty project with only the package installed', async () => {
    const app = path.join(work, 'app');
    cpSync(path.join(ROOT, 'scripts/smoke-test.js'), path.join(app, 'smoke-test.mjs'));
    writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'empty-app', private: true, version: '1.0.0' }));
    npm(['install', '--no-audit', '--no-fund', '--offline', build.tarball], app);
    expect(JSON.parse(readFileSync(path.join(app, 'package-lock.json'), 'utf8')).packages).toEqual(expect.not.objectContaining({ 'node_modules/@undo/shared': expect.anything() }));
    const account = await createAccount(api);
    const run = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['smoke-test.mjs', api.origin, account.email, '--api-only'], { cwd: app, env: { PATH: process.env.PATH, UNDO_PASSWORD: PASSWORD } });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('close', (code) => resolve({ code, out }));
    });
    expect(run.out).toMatch(/ok +.*restore/i);
    expect(run.code, run.out).toBe(0);
    expect(run.out).not.toContain(PASSWORD);
  }, 120_000);
});

describe('what the release build and the check refuse', () => {
  it('has no default name and refuses an invalid one', () => {
    expect(() => buildRelease({ name: '', out: path.join(work, 'x'), pack: false })).toThrow(expect.objectContaining({ code: 'NAME_MISSING' }));
    expect(() => buildRelease({ name: 'undo-sdk', out: path.join(work, 'x'), pack: false })).toThrow(expect.objectContaining({ code: 'NAME_INVALID' }));
    expect(() => buildRelease({ name: '@Undo/SDK', out: path.join(work, 'x'), pack: false })).toThrow(expect.objectContaining({ code: 'NAME_INVALID' }));
  });

  /** A copy of the built package, changed by `damage`, then checked. */
  function checkDamaged(damage) {
    const dir = mkdtempSync(path.join(work, 'damaged-'));
    cpSync(build.dir, dir, { recursive: true });
    damage(dir);
    try { checkPackage({ dir, name: NAME, version: build.version }); return []; } catch (error) { return error.problems || [error.message]; }
  }
  const editManifest = (change) => (dir) => {
    const file = path.join(dir, 'package.json');
    writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, 'utf8')))));
  };

  it('refuses files outside the allowlist', () => {
    expect(checkDamaged((d) => writeFileSync(path.join(d, 'lib', '.env'), 'X=1\n'))).toEqual(expect.arrayContaining([expect.stringContaining('lib/.env: not allowed')]));
    expect(checkDamaged((d) => writeFileSync(path.join(d, 'lib', 'notes.txt'), 'x\n'))).toEqual(expect.arrayContaining([expect.stringContaining('lib/notes.txt: not allowed')]));
    expect(checkDamaged((d) => writeFileSync(path.join(d, 'lib', 'index.js.map'), '{}'))).toEqual(expect.arrayContaining([expect.stringContaining('index.js.map: not allowed')]));
  });

  it('refuses a secret in any file, and names only the kind', () => {
    const secret = `undo_sk_${'a1b2c3d4'.repeat(4)}`;
    const problems = checkDamaged((d) => writeFileSync(path.join(d, 'README.md'), `${readFileSync(path.join(d, 'README.md'), 'utf8')}\nkey: ${secret}\n`));
    expect(problems).toEqual([expect.stringContaining('README.md: looks like it contains a secret (UNDO secret key)')]);
    expect(problems.join()).not.toContain(secret);
    const hex = checkDamaged((d) => writeFileSync(path.join(d, 'lib', 'leak.js'), `module.exports = '${'ab'.repeat(32)}';\n`));
    expect(hex).toEqual([expect.stringContaining('lib/leak.js: looks like it contains a secret (64-hex key)')]);
    const url = checkDamaged((d) => writeFileSync(path.join(d, 'lib', 'leak.js'), "module.exports = 'mongodb+srv://admin:pw@cluster.example.net/x';\n"));
    expect(url).toEqual([expect.stringContaining('(URL with a password)')]);
    expect(SECRET_PATTERNS.length).toBeGreaterThanOrEqual(10);
  });

  it('refuses dependencies, install scripts, a wrong name or version, and another licence', () => {
    expect(checkDamaged(editManifest((m) => ({ ...m, dependencies: { lodash: '^4' } })))).toEqual(expect.arrayContaining([expect.stringContaining('has dependencies')]));
    expect(checkDamaged(editManifest((m) => ({ ...m, scripts: { postinstall: 'node x.js' } })))).toEqual(expect.arrayContaining([expect.stringContaining('"postinstall" script')]));
    expect(checkDamaged(editManifest((m) => ({ ...m, name: '@other/sdk' })))).toEqual(expect.arrayContaining([expect.stringContaining('name is "@other/sdk"')]));
    expect(checkDamaged(editManifest((m) => ({ ...m, version: '9.9.9' })))).toEqual(expect.arrayContaining([expect.stringContaining('version is "9.9.9"')]));
    expect(checkDamaged(editManifest((m) => ({ ...m, license: 'MIT' })))).toEqual(expect.arrayContaining([expect.stringContaining('UNLICENSED')]));
  });

  it('refuses a leftover require of an internal or third-party package, and an ESM entry that differs', () => {
    expect(checkDamaged((d) => writeFileSync(path.join(d, 'lib', 'extra.js'), "require('@undo/shared');\n"))).toEqual(expect.arrayContaining([expect.stringContaining('imports "@undo/shared"')]));
    expect(checkDamaged((d) => writeFileSync(path.join(d, 'lib', 'extra.js'), "require('axios');\n"))).toEqual(expect.arrayContaining([expect.stringContaining('imports "axios"')]));
    expect(checkDamaged((d) => writeFileSync(path.join(d, 'lib', 'index.mjs'), "import sdk from './index.js';\nexport const { Undo } = sdk;\nexport default sdk;\n"))).toEqual(expect.arrayContaining([expect.stringContaining('lib/index.mjs: its exports differ')]));
  });
});
