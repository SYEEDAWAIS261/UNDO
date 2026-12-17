import '../models/index.js';
import { connectDatabase, createIndexes, disconnectDatabase } from '../config/database.js';

await connectDatabase();
await createIndexes();
console.log('Indexes are up to date.');
await disconnectDatabase();
