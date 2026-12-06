import { Schema, model } from 'mongoose';

/**
 * Poll question/options/votes are E2EE message payloads and are NOT stored
 * in plaintext. This stub only anchors a poll for authorization and ordering
 * (who may vote, when it closes) without revealing its content.
 */
const pollSchema = new Schema(
  {
    pollId: { type: String, required: true, unique: true },
    conversationId: { type: String, required: true, index: true },
    creator: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    closesAt: { type: Date },
  },
  { timestamps: true },
);

export const Poll = model('Poll', pollSchema);
