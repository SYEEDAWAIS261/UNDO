// Reads the options of "npm run keys:rotate". Kept apart from the command, so it can be tested
// without a database. Anything not listed below is refused, so a mistyped option never runs a
// different operation than the one intended.

export const USAGE = 'Usage: npm run keys:rotate -- [--apply] [--limit N] [--to-legacy] [--json] [--help]';
const FLAGS = new Set(['--apply', '--to-legacy', '--json', '--help']);
const LIMIT = /^[1-9][0-9]{0,8}$/; // a whole number from 1 to 999,999,999

/**
 * @param {string[]} argv the arguments after the script name
 * @returns {{ apply: boolean, legacy: boolean, json: boolean, help: boolean, limit: number }
 *          | { error: string }}
 */
export function parseRotateArgs(argv) {
  const options = { apply: false, legacy: false, json: false, help: false, limit: Infinity };
  const seen = new Set();
  const once = (name) => {
    if (seen.has(name)) return `${name} is given twice`;
    seen.add(name);
    return null;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (FLAGS.has(arg)) {
      const twice = once(arg);
      if (twice) return { error: twice };
      options[{ '--apply': 'apply', '--to-legacy': 'legacy', '--json': 'json', '--help': 'help' }[arg]] = true;
      continue;
    }
    if (arg === '--limit' || arg.startsWith('--limit=')) {
      const twice = once('--limit');
      if (twice) return { error: twice };
      const value = arg === '--limit' ? argv[(i += 1)] : arg.slice('--limit='.length);
      if (value === undefined || value === '') return { error: '--limit needs a whole number of records, for example --limit 10' };
      if (!LIMIT.test(value)) return { error: `--limit must be a whole number from 1 to 999999999, not "${value.slice(0, 20)}"` };
      options.limit = Number(value);
      continue;
    }
    return { error: `Unknown argument "${String(arg).slice(0, 40)}"` };
  }
  return options;
}
