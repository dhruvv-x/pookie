import { Schema, model } from 'mongoose';
import { LIMITS, PRIVACY_LEVELS } from '@pookie/shared';

const userSchema = new Schema(
  {
    /** HMAC-SHA256(PHONE_HASH_PEPPER, E.164 number). The raw number is never stored. */
    phoneHash: { type: String, required: true, unique: true, index: true },
    firebaseUid: { type: String, required: true, unique: true },
    displayName: { type: String, trim: true, maxlength: LIMITS.maxDisplayNameLength, default: '' },
    about: { type: String, trim: true, maxlength: LIMITS.maxAboutLength, default: '' },
    avatarMediaId: { type: Schema.Types.ObjectId, ref: 'Media' },
    privacy: {
      lastSeen: { type: String, enum: PRIVACY_LEVELS, default: 'contacts' },
      readReceipts: { type: Boolean, default: true },
      profilePhoto: { type: String, enum: PRIVACY_LEVELS, default: 'everyone' },
    },
    lastSeenAt: { type: Date },
    deletedAt: { type: Date },
  },
  { timestamps: true },
);

export const User = model('User', userSchema);
