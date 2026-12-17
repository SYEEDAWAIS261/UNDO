import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(file)) process.loadEnvFile(file);

const e = process.env;
export const port = Number(e.STORE_PORT || 4100);
export const mongoUri = e.STORE_MONGODB_URI || 'mongodb://127.0.0.1:27017/undo_demo_store?replicaSet=rs0&directConnection=true';
export const undoConfig = e.UNDO_PROJECT_ID && e.UNDO_PUBLIC_KEY && e.UNDO_SECRET_KEY ? {
  projectId: e.UNDO_PROJECT_ID, publicKey: e.UNDO_PUBLIC_KEY, secretKey: e.UNDO_SECRET_KEY, baseUrl: e.UNDO_API_URL || 'http://localhost:4000/api/v1',
} : null;
