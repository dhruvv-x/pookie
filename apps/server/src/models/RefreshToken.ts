import { Schema, model } from 'mongoose';

/**
 * Rotating refresh tokens. Only the SHA-256 hash is stored.
 * All tokens issued from one login share a `family`. If a token that was
 * already used is presented again (theft signal) the whole family is revoked.
 */
const refreshTokenSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    device: { type: Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
    family: { type: String, required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date },
    revokedAt: { type: Date },
  },
  { timestamps: true },
);

// Mongo deletes the document once expiresAt has passed.
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshToken = model('RefreshToken', refreshTokenSchema);
