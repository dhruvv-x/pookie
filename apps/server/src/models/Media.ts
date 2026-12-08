import { Schema, model } from 'mongoose';
import { LIMITS, MEDIA_STATUSES } from '@pookie/shared';

/**
 * Metadata for an ENCRYPTED blob stored in S3/R2. The file key never reaches
 * the server (it travels inside the E2EE message). No bytes live in MongoDB.
 */
const mediaSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    objectKey: { type: String, required: true, unique: true },
    thumbnailKey: { type: String },
    /** encrypted size in bytes */
    size: { type: Number, required: true, min: 1, max: LIMITS.maxMediaBytes },
    chunkSize: { type: Number, default: LIMITS.mediaChunkBytes },
    status: { type: String, enum: MEDIA_STATUSES, default: 'pending' },
    /** S3 multipart upload id (resumable uploads) */
    uploadId: { type: String },
    uploadedParts: { type: [{ partNumber: Number, etag: String }], default: [], _id: false },
    /** users allowed to get a signed download URL (sender + recipients) */
    allowedUsers: { type: [Schema.Types.ObjectId], default: [], index: true },
    /** group media: every CURRENT active member of this group may download (PROTOCOL.md section 8) */
    group: { type: Schema.Types.ObjectId, ref: 'Group', index: true },
    /** SHA-256 (hex) of the ciphertext, for integrity checks */
    sha256: { type: String },
    expiresAt: { type: Date },
  },
  { timestamps: true },
);

mediaSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Media = model('Media', mediaSchema);
