// Builds the SDK release: ONE npm package that contains the SDK and the two internal packages it
// uses (@undo/shared and @undo/integration-core), with no dependencies of its own.
//
//   npm run release:sdk -- --name <package name> [--out dist/sdk-release]
//
// The package name has no default: it is decided outside this script (see packages/sdk-node/RELEASE.md)
// and given with --name or SDK_PACKAGE_NAME. The version comes from packages/sdk-node/src/version.js.
//
// Writes <out>/package/ (the files that will be published) and <out>/<name>-<version>.tgz, then runs
// scripts/check-sdk-package.js on the result. Nothing is published.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkPackage } from './check-sdk-package.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
/** The internal packages copied into the release, and where they go inside it. */
const VENDOR = { '@undo/shared': 'packages/shared/src', '@undo/integration-core': 'packages/integration-core/src' };
// npm's rules for a package name, plus a scope: an unscoped name could collide with any public package.
const NAME = /^@[a-z0-9][a-z0-9-._]*\/[a-z0-9][a-z0-9-._]*$/;

export class ReleaseError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const walk = (dir) => readdirSync(dir).flatMap((f) => {
  const p = path.join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

/** Points every require of an internal package at its copy inside lib/vendor. */
function rewriteRequires(lib) {
  for (const file of walk(lib).filter((f) => f.endsWith('.js'))) {
    const source = readFileSync(file, 'utf8');
    const rewritten = source.replace(/require\((['"])(@undo\/[\w-]+)\1\)/g, (match, quote, name) => {
      if (!VENDOR[name]) throw new ReleaseError('UNKNOWN_INTERNAL_PACKAGE', `${path.relative(lib, file)} requires ${name}, which the release does not bundle`);
      let rel = path.relative(path.dirname(file), path.join(lib, 'vendor', name.slice('@undo/'.length))).split(path.sep).join('/');
      if (!rel.startsWith('.')) rel = `./${rel}`;
      return `require(${quote}${rel}${quote})`;
    });
    if (rewritten !== source) writeFileSync(file, rewritten);
  }
}

export function buildRelease({ name = process.env.SDK_PACKAGE_NAME, out = path.join(ROOT, 'dist/sdk-release'), pack = true } = {}) {
  if (!name) throw new ReleaseError('NAME_MISSING', 'Give the package name with --name or SDK_PACKAGE_NAME. It has no default: see packages/sdk-node/RELEASE.md');
  if (!NAME.test(name) || name.length > 214) throw new ReleaseError('NAME_INVALID', `"${name}" is not a valid scoped npm package name`);
  delete require.cache[require.resolve('../packages/sdk-node/src/version.js')];
  const { SDK_VERSION } = require('../packages/sdk-node/src/version.js');
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(SDK_VERSION)) throw new ReleaseError('VERSION_INVALID', `version.js has "${SDK_VERSION}", not a release version`);
  const source = JSON.parse(readFileSync(path.join(ROOT, 'packages/sdk-node/package.json'), 'utf8'));

  rmSync(out, { recursive: true, force: true });
  const pkg = path.join(out, 'package');
  const lib = path.join(pkg, 'lib');
  mkdirSync(lib, { recursive: true });
  cpSync(path.join(ROOT, 'packages/sdk-node/src'), lib, { recursive: true });
  for (const [dep, dir] of Object.entries(VENDOR)) cpSync(path.join(ROOT, dir), path.join(lib, 'vendor', dep.slice('@undo/'.length)), { recursive: true });
  rewriteRequires(lib);

  // Written first: it marks lib/ as CommonJS, whatever the folder around it says.
  const manifest = {
    name,
    version: SDK_VERSION,
    description: source.description,
    license: 'UNLICENSED',
    type: 'commonjs',
    main: './lib/index.js',
    exports: { '.': { import: './lib/index.mjs', require: './lib/index.js', default: './lib/index.js' }, './package.json': './package.json' },
    files: ['lib', 'README.md'],
    engines: source.engines,
    sideEffects: false,
    publishConfig: { access: 'public' },
  };
  writeFileSync(path.join(pkg, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  // ESM entry: the same objects as the CommonJS one, so both kinds of import share one client class.
  const names = Object.keys(require(path.join(lib, 'index.js'))).sort();
  writeFileSync(path.join(lib, 'index.mjs'), `// ES module entry point. It re-exports the CommonJS build, so both share the same objects.\nimport sdk from './index.js';\n\nexport const { ${names.join(', ')} } = sdk;\nexport default sdk;\n`);

  const readme = readFileSync(path.join(ROOT, 'packages/sdk-node/README.md'), 'utf8').replaceAll('@undo/sdk', name);
  writeFileSync(path.join(pkg, 'README.md'), readme);

  let tarball = null;
  if (pack) {
    if (!process.env.npm_execpath) throw new ReleaseError('USAGE', 'Start this with "npm run release:sdk -- --name <package name>"');
    // npm's own script is run with Node.js: on Windows "npm" is a batch file that would need a shell.
    const [packed] = JSON.parse(execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--json', '--pack-destination', out], { cwd: pkg, stdio: ['ignore', 'pipe', 'inherit'] }).toString());
    tarball = path.join(out, packed.filename);
  }
  const check = checkPackage({ dir: pkg, name, version: SDK_VERSION, tarball });
  return { name, version: SDK_VERSION, dir: pkg, tarball, exports: names, check };
}

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = buildRelease({ name: arg('--name') || process.env.SDK_PACKAGE_NAME, out: arg('--out') ? path.resolve(arg('--out')) : undefined });
    console.log(`Built ${result.name}@${result.version}: ${result.check.files.length} files, ${result.check.unpackedBytes} bytes unpacked`);
    if (result.tarball) console.log(`Package: ${result.tarball}\nsha256 ${result.check.sha256}`);
    console.log('Checks passed: allowlist, manifest, secrets, CommonJS and ESM load. Nothing was published.');
  } catch (error) {
    console.error(`SDK release build failed: ${error.message}`);
    process.exitCode = 1;
  }
}

