// Puts the original catalogue back directly, without telling UNDO.
import mongoose from 'mongoose';
import { resetCatalogue } from './app.js';
import { mongoUri } from './config.js';
import { productSchema } from './product.js';

await mongoose.connect(mongoUri);
await resetCatalogue(mongoose.model('Product', productSchema));
console.log('The demo catalogue was reset.');
await mongoose.disconnect();
