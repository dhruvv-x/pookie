import { Schema, model } from 'mongoose';
import { LIMITS, PRIVACY_LEVELS } from '@pookie/shared';

const userSchema = new Schema(
  {
    /** Always stored trimmed + lowercase. Unique. Contact discovery is an EXACT match on this field only. */
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
    /**
     * bcrypt hash. Absent for Google-only accounts, and REMOVED when a Google login takes over a
     * password account (see services/google.ts). Never returned by default queries.
     */
    passwordHash: { type: String, select: false },
    /** Google account id ("sub" claim). Unique when present. */
    googleSub: { type: String, unique: true, sparse: true },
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
