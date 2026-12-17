import mongoose from 'mongoose';

/** An ordinary product model. Nothing in it refers to UNDO. */
export const productSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  category: String,
  price: { type: Number, required: true, min: 0 },
  stock: { type: Number, required: true, min: 0, default: 0 },
  description: { type: String, default: '' },
  specs: { type: Map, of: String },
  images: [{ _id: false, url: String, alt: String }],
}, { timestamps: true });
