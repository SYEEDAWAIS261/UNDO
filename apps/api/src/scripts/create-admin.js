// npm run admin:create -- you@example.com
// Gives platform administration to an existing account and confirms its email address, so the first
// account can be used before email delivery is configured.
import { AuditLog, User } from '../models/index.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';

const email = process.argv[2]?.toLowerCase();
if (!email) {
  console.error('Usage: npm run admin:create -- you@example.com');
  process.exit(1);
}
await connectDatabase();
const user = await User.findOneAndUpdate({ email, status: 'active' }, [{ $set: { platformRole: 'admin', emailVerifiedAt: { $ifNull: ['$emailVerifiedAt', '$$NOW'] } } }], { updatePipeline: true });
if (user) {
  await AuditLog.create({ category: 'admin', action: 'admin.granted', actor: { label: 'command line' }, target: user.publicId });
  console.log(`${email} is now a platform administrator.`);
} else {
  console.error(`No active account uses ${email}. Register it in the web app first.`);
  process.exitCode = 1;
}
await disconnectDatabase();
