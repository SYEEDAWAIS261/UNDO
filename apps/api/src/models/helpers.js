import mongoose from 'mongoose';
import { publicId } from '../utils/crypto.js';

export const { Schema } = mongoose;
export const ref = (model, options = {}) => ({ type: Schema.Types.ObjectId, ref: model, ...options });
export const publicIdField = (prefix) => ({ type: String, required: true, unique: true, immutable: true, default: () => publicId(prefix) });
export const payloadField = { _id: false, encoding: String, data: Buffer };

export function define(name, fields, { indexes = [], ...options } = {}) {
  const schema = new Schema(fields, { timestamps: true, minimize: false, ...options });
  for (const [spec, opts] of indexes) schema.index(spec, opts);
  return mongoose.model(name, schema);
}
