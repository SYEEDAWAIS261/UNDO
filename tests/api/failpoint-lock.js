// MongoDB has one failCommand failpoint per server. Test files that set it would switch off each
// other's failpoint when they ran side by side, so they take this lock, held in a shared database,
// for their whole run: one such file at a time, whichever worker runs it.
import crypto from 'node:crypto';
import mongoose from 'mongoose';

const HOLD_MS = 10 * 60_000;
// A driver client of its own: mongoose.disconnect() in a file's teardown closes every mongoose
// connection, and must not leave this lock unreleased.
let client; let token;

/** Waits until no other file holds the failpoint. A lock left by a killed run expires after HOLD_MS. */
export async function lockFailpoint() {
  const uri = new URL(process.env.TEST_MONGODB_URI);
  uri.pathname = '/undo_test_locks';
  client = await new mongoose.mongo.MongoClient(uri.toString()).connect();
  const locks = client.db().collection('locks');
  token = crypto.randomBytes(8).toString('hex');
  for (;;) {
    const now = new Date();
    await locks.deleteOne({ _id: 'failCommand', until: { $lt: now } });
    try {
      await locks.insertOne({ _id: 'failCommand', token, until: new Date(now.getTime() + HOLD_MS) });
      return;
    } catch (error) {
      if (error.code !== 11000) throw error;
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
  }
}

export async function unlockFailpoint() {
  if (!client) return;
  await client.db().collection('locks').deleteOne({ _id: 'failCommand', token });
  await client.close();
  client = null;
}
