// Keeps the documentation honest: examples parse, SDK names exist, and links lead somewhere.
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const acorn = require('acorn');
const sdk = require('@undo/sdk');
const root = path.resolve(import.meta.dirname, '../../apps/docs');
const files = ['guides', 'sdk', 'api'].flatMap((dir) => readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.md')).map((f) => ({ name: `${dir}/${f}`, slug: f.replace(/^\d+-|\.md$/g, ''), text: readFileSync(path.join(root, dir, f), 'utf8') })));
const blocks = (text, lang) => [...text.matchAll(/```(\w+)\n([\s\S]*?)```/g)].filter((m) => m[1] === lang).map((m) => m[2]);
const slugs = new Set(files.map((f) => f.slug));
const methods = new Set(Object.getOwnPropertyNames(sdk.Undo.prototype));

describe.each(files)('$name', ({ text }) => {
  it('has JavaScript examples that parse', () => {
    for (const code of blocks(text, 'js')) acorn.parse(code, { ecmaVersion: 'latest', sourceType: /^import /m.test(code) ? 'module' : 'script', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
  });
  it('has valid JSON examples', () => { for (const code of blocks(text, 'json')) JSON.parse(code); });
  it('only mentions SDK methods and exports that exist', () => {
    for (const [, name] of text.matchAll(/\bundo\.(\w+)\(/g)) expect(methods, name).toContain(name);
    for (const [, names] of text.matchAll(/\{([^}]+)\} (?:= require\(|from )'@undo\/sdk'/g)) for (const n of names.split(',')) expect(sdk[n.trim()], n).toBeTypeOf('function');
  });
  it('only links to guides that exist', () => { for (const [, slug] of text.matchAll(/\]\(\/docs\/([\w-]+)\)/g)) expect(slugs, slug).toContain(slug); });
});

it('covers all 22 topics', () => expect(files).toHaveLength(22));
