// npm run admin:reset-2fa -- person@example.com [--yes]
//
// Turns off two-factor authentication for someone who lost both their authenticator app and their
// recovery codes, including the last platform administrator. Running this needs access to the server
// and its database, which is the authority here (as for admin:create).
//
// Without --yes nothing changes: it shows what would happen and exits with code 2.
// With --yes it uses the same reset as the admin page: every session of the person ends, waiting
// sign-ins are cancelled, an audit entry is written in the same transaction, and the person is told
// by email. An account marked as using two-factor whose record is missing is repaired.
//
// Exit codes: 0 done (or nothing to do), 1 usage error, unknown account or failure, 2 dry run.
// It never prints a password, a secret or a code.
import { parseArgs } from 'node:util';
import { env } from '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { User } from '../models/index.js';
import { resetPreview, resetTwoFactor } from '../services/two-factor.service.js';

const USAGE = 'Usage: npm run admin:reset-2fa -- person@example.com [--yes]';

/** a***@example.com: enough to recognise the account, little to copy from a terminal. */
const masked = (email) => {
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
};

/** Host and database name only: never the user name or password in the connection string. */
function databaseLabel(uri) {
  try {
    const url = new URL(uri);
    return `${url.host}${url.pathname}`;
  } catch {
    return '(unreadable MONGODB_URI)';
  }
}

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { yes: { type: 'boolean', default: false } } });
} catch (error) {
  console.error(`${error.message}\n${USAGE}`);
  process.exit(1);
}
const email = args.positionals[0]?.trim().toLowerCase();
if (!email || args.positionals.length > 1 || !email.includes('@')) {
  console.error(USAGE);
  process.exit(1);
}

await connectDatabase();
try {
  const target = await User.findOne({ email, status: { $ne: 'deleted' } });
  if (!target) {
    console.error(`No account uses ${masked(email)}.`);
    process.exitCode = 1;
  } else {
    const preview = await resetPreview(target);
    const who = `${masked(target.email)} (${target.publicId}, ${target.platformRole === 'admin' ? 'platform administrator' : 'user'}, ${target.status})`;
    if (preview.state === 'off') {
      console.log(`Two-factor authentication is not on for ${who}. Nothing to do.`);
    } else if (!args.values.yes) {
      console.log(`Database: ${databaseLabel(env.MONGODB_URI)}`);
      console.log(`Account:  ${who}`);
      console.log(preview.state === 'on'
        ? `Two-factor authentication: on since ${preview.enabledAt.toISOString()}`
        : 'Two-factor authentication: marked on, but its record is missing (signing in is refused). The reset repairs this.');
      console.log(`Sessions that would end: ${preview.sessions}`);
      console.log('Nothing was changed. Run again with --yes to reset.');
      process.exitCode = 2;
    } else {
      const result = await resetTwoFactor({ target, actor: { label: 'command line' } });
      console.log(`Two-factor authentication was ${result.repaired ? 'repaired (turned off)' : 'reset'} for ${who}.`);
      console.log(`Sessions ended: ${result.sessionsEnded}. The person was told by email (if email delivery is configured).`);
    }
  }
} catch (error) {
  console.error(`Reset failed, nothing was changed: ${error.code || error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  await disconnectDatabase();
}
