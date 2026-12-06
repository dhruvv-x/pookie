import { Schema, model } from 'mongoose';
import { LIMITS } from '@pookie/shared';

/** Per-user view of a chat (ChatSettings). Pin/archive/mute are per user. */
const conversationSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    conversationId: { type: String, required: true },
    kind: { type: String, enum: ['direct', 'group'], required: true },
    peer: { type: Schema.Types.ObjectId, ref: 'User' },
    group: { type: Schema.Types.ObjectId, ref: 'Group' },
    pinnedAt: { type: Date },
    archived: { type: Boolean, default: false },
    mutedUntil: { type: Date },
    disappearingSeconds: {
      type: Number,
      default: 0,
      validate: {
        validator: (n: number) => (LIMITS.disappearingPresets as readonly number[]).includes(n),
        message: 'unsupported disappearing timer',
      },
    },
    /** highest inbox seq the user has read in this chat (for unread counts) */
    lastReadSeq: { type: Number, default: 0 },
  },
  { timestamps: true },
);

conversationSchema.index({ owner: 1, conversationId: 1 }, { unique: true });
conversationSchema.index({ owner: 1, archived: 1, pinnedAt: -1 });

export const Conversation = model('Conversation', conversationSchema);
