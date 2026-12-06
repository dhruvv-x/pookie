import { Schema, model } from 'mongoose';
import { GROUP_ROLES } from '@pookie/shared';

const groupMemberSchema = new Schema(
  {
    group: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    role: { type: String, enum: GROUP_ROLES, default: 'member' },
    addedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    joinedAt: { type: Date, default: Date.now },
    /** soft remove keeps history for epoch/audit; active members have no removedAt */
    removedAt: { type: Date },
  },
  { timestamps: true },
);

groupMemberSchema.index({ group: 1, user: 1 }, { unique: true });
groupMemberSchema.index({ user: 1, removedAt: 1 });

export const GroupMember = model('GroupMember', groupMemberSchema);
