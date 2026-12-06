import { Schema, model } from 'mongoose';

/** Sticker packs are public assets (same bytes for everyone), so not E2EE. */
const stickerSchema = new Schema(
  {
    objectKey: { type: String, required: true },
    emoji: { type: String, maxlength: 8 },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    animated: { type: Boolean, default: false },
  },
  { _id: false },
);

const stickerPackSchema = new Schema(
  {
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    author: { type: String, trim: true, maxlength: 60 },
    /** null = built-in/official pack; set for user-created custom packs */
    owner: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    isPublic: { type: Boolean, default: false },
    stickers: { type: [stickerSchema], default: [], validate: [(a: unknown[]) => a.length <= 60, 'max 60 stickers'] },
  },
  { timestamps: true },
);

export const StickerPack = model('StickerPack', stickerPackSchema);
