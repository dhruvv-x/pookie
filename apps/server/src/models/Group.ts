import { Schema, model } from 'mongoose';
import { LIMITS } from '@pookie/shared';

const groupSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: LIMITS.maxGroupNameLength },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    avatarMediaId: { type: Schema.Types.ObjectId, ref: 'Media' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    memberCount: { type: Number, default: 0 },
    /** Incremented on every membership removal => everyone rotates sender keys */
    senderKeyEpoch: { type: Number, default: 0 },
    disappearingSeconds: { type: Number, default: 0 },
    deletedAt: { type: Date },
  },
  { timestamps: true },
);

export const Group = model('Group', groupSchema);
