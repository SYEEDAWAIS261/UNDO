#!/usr/bin/env node
// Starts a MongoDB server for CI where Docker is not available (the Windows job), and waits
// until it accepts writes. It uses the MongoDB driver that comes with the API's mongoose.
//
//   node scripts/ci-mongo.mjs --mongod <path to mongod> --dbpath <empty folder> [--port 27017] [--standalone]
//
// Without --standalone the server is a one-member replica set named rs0, as in docker-compose.yml.
// The server keeps running after this script exits; its process id is written to <dbpath>/mongod.pid.
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';

const { MongoClient } = mongoose.mongo;

const { values } = parseArgs({
  options: {
    mongod: { type: 'string' }, dbpath: { type: 'string' }, port: { type: 'string', default: '27017' },
    standalone: { type: 'boolean', default: false }, timeout: { type: 'string', default: '60' },
  },
});
if (!values.mongod || !values.dbpath) {
  console.error('Usage: node scripts/ci-mongo.mjs --mongod <path> --dbpath <folder> [--port 27017] [--standalone]');
  process.exit(2);
}

const port = Number(values.port);
const dbpath = path.resolve(values.dbpath);
mkdirSync(dbpath, { recursive: true });
const log = path.join(dbpath, 'mongod.log');
const args = ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--logpath', log];
if (!values.standalone) args.push('--replSet', 'rs0');
// CI only: failpoints simulate writes that a majority does not confirm in time (write-concern.test.js).
args.push('--setParameter', 'enableTestCommands=1');

// Another server on the port would answer the readiness check below in place of ours.
const inUse = await new Promise((resolve) => {
  const socket = net.connect({ host: '127.0.0.1', port }, () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});
if (inUse) { console.error(`Port ${port} is already in use. Stop that server or choose another --port`); process.exit(1); }

const out = openSync(path.join(dbpath, 'mongod.out'), 'a');
const child = spawn(values.mongod, args, { detached: true, stdio: ['ignore', out, out], windowsHide: true });
let exited = null;
child.on('exit', (code) => { exited = code; });
child.on('error', (error) => { console.error(`Could not start mongod: ${error.message}`); process.exit(1); });
writeFileSync(path.join(dbpath, 'mongod.pid'), String(child.pid));

const deadline = Date.now() + Number(values.timeout) * 1000;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const uri = `mongodb://127.0.0.1:${port}/?directConnection=true`;

async function ready() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 1000 });
  try {
    await client.connect();
    const admin = client.db('admin');
    if (!values.standalone) {
      try {
        await admin.command({ replSetGetStatus: 1 });
      } catch (error) {
        if (error.codeName !== 'NotYetInitialized') throw error;
        await admin.command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: `127.0.0.1:${port}` }] } });
      }
      const hello = await admin.command({ hello: 1 });
      if (!hello.isWritablePrimary) return false;
    }
    await client.db('ci_probe').collection('probe').insertOne({ at: new Date() });
    await client.db('ci_probe').dropDatabase();
    return true;
  } catch {
    return false;
  } finally {
    await client.close().catch(() => {});
  }
}

while (!(await ready()) || exited !== null) {
  if (exited !== null) { console.error(`mongod exited with code ${exited}. See ${log}`); process.exit(1); }
  if (Date.now() > deadline) { console.error(`mongod was not ready within ${values.timeout} s. See ${log}`); process.exit(1); }
  await wait(500);
}
child.unref();
console.log(`MongoDB is ready on port ${port} (${values.standalone ? 'standalone' : 'replica set rs0'}), process ${child.pid}`);
process.exit(0);
