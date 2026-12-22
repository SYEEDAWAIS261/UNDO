// Checks a built SDK release before anything can publish it:
//
//   npm run release:sdk:check -- <dist/sdk-release/package> --name <package name> [--tarball <file.tgz>]
//
// 1 manifest: name, version (= version.js), UNLICENSED, no dependencies, no install scripts, exports
// 2 allowlist: exactly package.json, README.md and lib/**/*.js|.mjs, as npm itself would publish them
//   ("npm pack --dry-run"), and the same list inside the tarball
// 3 secrets: no API secret, webhook secret, private key, token, 64-hex key or password-bearing URL
// 4 code: no require of an internal or third-party package; CommonJS and ESM load with the same exports
// 5 size: under 300 KB unpacked
// Exit codes: 0 passed, 1 a check failed (each problem is listed; no file contents are printed).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { builtinModules, createRequire } from 'node:module';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const MAX_UNPACKED = 300 * 1024;
const ALLOWED = [/^package\.json$/, /^README\.md$/, /^lib\/(?:[\w-]+\/)*[\w.-]+\.js$/, /^lib\/index\.mjs$/];
const REQUIRED = ['package.json', 'README.md', 'lib/index.js', 'lib/index.mjs'];
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'preprepare', 'postprepare', 'prepublish'];
/** What a secret looks like. A match is reported by file and kind only, never by its text. */
export const SECRET_PATTERNS = [
  ['UNDO secret key', /undo_sk_[A-Za-z0-9_-]{16,}/],
  ['UNDO webhook secret', /undo_whsec_[A-Za-z0-9_-]{16,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['64-hex key', /\b[0-9a-fA-F]{64}\b/],
  ['URL with a password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/'"`:@]+:[^\s/'"`@]+@/i],
];

const walk = (dir, base = dir) => readdirSync(dir).flatMap((f) => {
  const p = path.join(dir, f);
  return statSync(p).isDirectory() ? walk(p, base) : [path.relative(base, p).split(path.sep).join('/')];
});

/** File names inside an npm tarball (gzip, then tar with every entry under package/). */
export function tarballFiles(file) {
  const tar = zlib.gunzipSync(readFileSync(file));
  const files = [];
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const name = `${field(345, 155) ? `${field(345, 155)}/` : ''}${field(0, 100)}`;
    const size = parseInt(field(124, 12).trim() || '0', 8);
    if (['0', '\0', ''].includes(field(156, 1))) files.push(name.replace(/^package\//, ''));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files.sort();
}

/** What npm would publish from `dir`, by npm itself when it is available. */
function publishList(dir) {
  if (!process.env.npm_execpath) return { files: walk(dir).sort(), by: 'file system' };
  const [result] = JSON.parse(execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--dry-run', '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString());
  return { files: result.files.map((f) => f.path).sort(), by: 'npm pack --dry-run' };
}

export function checkPackage({ dir, name, version, tarball }) {
  const problems = [];
  const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));

  // 1 manifest
  if (manifest.name !== name) problems.push(`package.json: name is "${manifest.name}", expected "${name}"`);
  if (version && manifest.version !== version) problems.push(`package.json: version is "${manifest.version}", expected "${version}"`);
  if (manifest.license !== 'UNLICENSED') problems.push('package.json: license must be UNLICENSED');
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    if (manifest[key] && Object.keys(manifest[key]).length) problems.push(`package.json: has ${key}; the release must not depend on any package`);
  }
  for (const script of INSTALL_SCRIPTS) if (manifest.scripts?.[script]) problems.push(`package.json: has a "${script}" script, which would run on users' machines`);
  if (manifest.private) problems.push('package.json: is marked private');
  if (manifest.exports?.['.']?.require !== './lib/index.js' || manifest.exports?.['.']?.import !== './lib/index.mjs') problems.push('package.json: exports must map require to ./lib/index.js and import to ./lib/index.mjs');
  if (manifest.engines?.node !== '>=18') problems.push('package.json: engines.node must be >=18');

  // 2 allowlist
  const { files, by } = publishList(dir);
  for (const file of files) if (!ALLOWED.some((re) => re.test(file))) problems.push(`${file}: not allowed in the package`);
  for (const file of REQUIRED) if (!files.includes(file)) problems.push(`${file}: missing`);
  let sha256 = null;
  if (tarball) {
    const packed = tarballFiles(tarball);
    if (JSON.stringify(packed) !== JSON.stringify(files)) problems.push(`tarball: its files differ from what ${by} lists`);
    sha256 = crypto.createHash('sha256').update(readFileSync(tarball)).digest('hex');
  }

  // 3 secrets, 4 code, 5 size
  let unpackedBytes = 0;
  const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
  for (const file of files) {
    const text = readFileSync(path.join(dir, file), 'utf8');
    unpackedBytes += Buffer.byteLength(text);
    for (const [kind, re] of SECRET_PATTERNS) if (re.test(text)) problems.push(`${file}: looks like it contains a secret (${kind})`);
    if (!/\.(m?js)$/.test(file)) continue;
    for (const [, spec] of text.matchAll(/(?:require\(|from\s+|import\()\s*['"]([^'"]+)['"]/g)) {
      if (spec.startsWith('.')) continue;
      if (!builtins.has(spec)) problems.push(`${file}: imports "${spec}", which is not part of the package or of Node.js`);
    }
  }
  if (unpackedBytes > MAX_UNPACKED) problems.push(`package: ${unpackedBytes} bytes unpacked, more than ${MAX_UNPACKED}`);

  if (!problems.some((p) => p.startsWith('lib/index'))) {
    const run = (args) => execFileSync(process.execPath, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
    try {
      const cjs = run(['-e', `console.log(Object.keys(require(${JSON.stringify(path.join(dir, 'lib/index.js'))})).sort().join(','))`]);
      const esm = run(['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(path.join(dir, 'lib/index.mjs')).href)}); const c = (await import('node:module')).createRequire(import.meta.url)(${JSON.stringify(path.join(dir, 'lib/index.js'))}); console.log(m.Undo === c.Undo && m.default === c ? Object.keys(m).filter((k) => k !== 'default').sort().join(',') : 'DIFFERENT OBJECTS')`]);
      if (esm !== cjs) problems.push(`lib/index.mjs: its exports differ from the CommonJS entry (${esm === 'DIFFERENT OBJECTS' ? 'different objects' : 'different names'})`);
    } catch (error) {
      problems.push(`lib/index: does not load (${String(error.stderr || error.message).split('\n').find((l) => /Error/.test(l)) || 'error'})`);
    }
  }

  if (problems.length) {
    const error = new Error(`The package failed ${problems.length} check(s):\n  ${problems.join('\n  ')}`);
    error.code = 'PACKAGE_CHECK_FAILED';
    error.problems = problems;
    throw error;
  }
  return { files, listedBy: by, unpackedBytes, sha256 };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  const arg = (flag) => { const i = process.argv.indexOf(flag); return i > -1 ? process.argv[i + 1] : undefined; };
  try {
    if (!dir || !arg('--name')) throw new Error('Usage: npm run release:sdk:check -- <package folder> --name <package name> [--tarball <file.tgz>]');
    const { SDK_VERSION: version } = createRequire(import.meta.url)(path.join(fileURLToPath(new URL('..', import.meta.url)), 'packages/sdk-node/src/version.js'));
    const result = checkPackage({ dir: path.resolve(dir), name: arg('--name'), version, tarball: arg('--tarball') && path.resolve(arg('--tarball')) });
    console.log(`Package checks passed: ${result.files.length} files (${result.listedBy}), ${result.unpackedBytes} bytes${result.sha256 ? `, sha256 ${result.sha256}` : ''}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
