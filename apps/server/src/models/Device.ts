import { Schema, model } from 'mongoose';
import { PLATFORMS } from '@pookie/shared';

/** One row per logged-in device. Public key material only. */
const deviceSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    /** client-generated uuid, also used in message envelopes */
    deviceId: { type: String, required: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    platform: { type: String, enum: PLATFORMS, required: true },
    /** X25519 public key, base64 (key agreement) */
    identityKey: { type: String, required: true },
    /** Ed25519 public key, base64 (signatures; sender keys in groups) */
    signingKey: { type: String, required: true },
    /** Ed25519 signature by signingKey over identityKey (binds the two keys) */
    identityKeySignature: { type: String, required: true },
    /** current rotating signed prekey, public part (docs/PROTOCOL.md section 26) */
    signedPrekey: {
      type: new Schema(
        {
          id: { type: Number, required: true },
          publicKey: { type: String, required: true },
          signature: { type: String, required: true },
          createdAt: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    /** earlier prekeys the server still accepts for a while (section 26.4) */
    retiredPrekeys: {
      type: [new Schema({ id: { type: Number, required: true }, retiredAt: { type: Date, required: true } }, { _id: false })],
      default: undefined,
    },
    fcmToken: { type: String },
    lastSeenAt: { type: Date, default: Date.now },
    revokedAt: { type: Date },
  },
  { timestamps: true },
);

deviceSchema.index({ deviceId: 1 }, { unique: true });
deviceSchema.index({ user: 1, revokedAt: 1 });

export const Device = model('Device', deviceSchema);
