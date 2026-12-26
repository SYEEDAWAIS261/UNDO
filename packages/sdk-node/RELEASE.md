# Releasing the SDK

The release is **one npm package**: the SDK with `@undo/shared` and `@undo/integration-core` bundled inside (`lib/vendor`), no dependencies, no install scripts, licence `UNLICENSED` (proprietary: npm grants no rights to use it). It loads with `require` and with `import` on Node.js 18 and later.

## The package name is not decided yet

The preferred name is `@undo/sdk`. The npm scope `@undo` belongs to another npm account, so that name cannot be published by us unless that account transfers the scope. Scopes that were free when checked on 22 December 2026: `@undohq`, `@undo-io`, `@undoapp`, `@getundo`, `@undo-sdk`, `@undodev`, `@undo-labs`, `@undoplatform`. A scope is taken by creating an npm organization with that name.

Until a name is chosen and its scope is ours:

- the build needs the name given explicitly (`--name`); it has no default;
- the release workflow stops at its first check, because the repository variable `SDK_PACKAGE_NAME` is empty;
- the documentation keeps `@undo/sdk` in code examples (the name local builds use) and says the SDK is not on the registry yet.

## Version

`src/version.js` is the only place the version is written (`1.0.0-rc.2` now). The package gets it at build time, every request sends it in the `User-Agent` header (`undo-sdk-node/<version> node/<node version>`, the same first part as before), and the release workflow refuses a tag that differs from it. The workspace packages keep their internal version `1.0.0`; they are never published.

A pre-release (a version with `-`) is published under the npm tag `next`, so `npm install <name>` keeps installing the newest final version.

## Building and checking locally

```bash
npm run release:sdk -- --name @undo/sdk
```

It writes `dist/sdk-release/package/` and `dist/sdk-release/<name>-<version>.tgz`, then checks them (`scripts/check-sdk-package.js`): the manifest, an allowlist of exactly `package.json`, `README.md` and `lib/**/*.js|.mjs` (as `npm pack --dry-run` and the tarball list them), a scan for secrets, no require of anything but Node.js and the package itself, the same exports from `require` and `import`, and a size limit. Nothing is published.

Tests: `tests/api/sdk-release.test.js` installs the tarball into an empty project and runs the full lifecycle against a real API; `tests/sdk-compat/run.cjs` checks the installed package without any test framework. CI runs that check on Node 18, 20, 22, 24 and 26.

## Publishing (each step needs the owner's approval)

1. Choose the name and create the npm organization for its scope. Add the owners who may publish, with two-factor authentication.
2. On npmjs.com, add a trusted publisher for the package: GitHub Actions, this repository, workflow `release-sdk.yml`, environment `npm-release`. No npm token is stored in GitHub. (npm may require the package to exist before a trusted publisher can be added; if so, the first version is published once by an owner from their own machine with `npm publish <file>.tgz --access public --tag next`, using the file the workflow built.)
3. In GitHub, create the environment `npm-release` with required reviewers, and allow only tags `sdk-v*` to deploy to it. Set the repository variable `SDK_PACKAGE_NAME`.
4. Change the package name in the documentation (`apps/docs/sdk/05-sdk-installation.md`, the adapter guide, the examples) from the local-build wording to `npm install <name>`.
5. Push a tag `sdk-v<version>` on a commit of the default branch. The workflow builds, runs the tests, checks the package, installs it on every Node version, then waits for approval and publishes that exact file (its SHA-256 is checked before publishing).

## Upgrading to 1.0.0-rc.2

- History records stored data only: Mongoose virtuals, getters and `toObject` transforms are ignored. A schema whose transform hid fields now shows them to UNDO unless they are excluded (a warning is logged once).
- Calculated fields in older history are skipped during a restore and reported (`skippedFields`); `excludeFields` now also applies to restore results, with private checks where evidence was removed.
- Results and log lines carry codes and correlation IDs, never error messages. Use `onRestoreError` for full errors inside your application.
- **Upgrade the UNDO server first.** With an older server the SDK refuses, before writing, restores that would need a skip or private checks. See the guide Restore handlers, section Compatibility.
