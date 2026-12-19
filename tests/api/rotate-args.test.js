// The options of "npm run keys:rotate": everything not documented is refused before any database access.
import { describe, expect, it } from 'vitest';
import { parseRotateArgs } from '../../apps/api/src/scripts/rotate-secrets-args.js';

describe('npm run keys:rotate options', () => {
  it.each([
    [[], { apply: false, legacy: false, json: false, help: false, limit: Infinity }],
    [['--apply'], { apply: true, limit: Infinity }],
    [['--apply', '--limit', '10'], { apply: true, limit: 10 }],
    [['--limit=10', '--apply'], { apply: true, limit: 10 }],
    [['--apply', '--to-legacy', '--json'], { apply: true, legacy: true, json: true }],
    [['--limit', '999999999'], { limit: 999999999 }],
    [['--help'], { help: true }],
  ])('accepts %j', (argv, expected) => {
    expect(parseRotateArgs(argv)).toMatchObject(expected);
  });

  it.each([
    [['--limit', '1.5'], /whole number/],
    [['--limit', 'Infinity'], /whole number/],
    [['--limit', '0x10'], /whole number/],
    [['--limit', '1e3'], /whole number/],
    [['--limit', '-5'], /whole number/],
    [['--limit', '0'], /whole number/],
    [['--limit', '010'], /whole number/],
    [['--limit', '1000000000'], /whole number/],
    [['--limit', 'abc'], /whole number/],
    [['--limit', ' 5'], /whole number/],
    [['--limit'], /needs a whole number/],
    [['--limit='], /needs a whole number/],
    [['--limit', '2', '--limit', '9'], /--limit is given twice/],
    [['--limit=2', '--limit', '9'], /--limit is given twice/],
    [['--apply', '--apply'], /--apply is given twice/],
    [['apply'], /Unknown argument "apply"/],
    [['--bogus'], /Unknown argument "--bogus"/],
    [['-a'], /Unknown argument/],
    [['--APPLY'], /Unknown argument/],
    [['--apply', 'extra'], /Unknown argument "extra"/],
  ])('refuses %j', (argv, message) => {
    const result = parseRotateArgs(argv);
    expect(result.error).toMatch(message);
    expect(Object.keys(result)).toEqual(['error']);
  });
});
