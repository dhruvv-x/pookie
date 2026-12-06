import { Schema, model } from 'mongoose';
import { REPORT_REASONS } from '@pookie/shared';

/**
 * Reports contain ONLY what the reporting user chooses to attach (the app
 * decrypts those messages on their device and uploads them as evidence).
 * The server cannot read other messages; that is the point of E2EE.
 */
const reportSchema = new Schema(
  {
    reporter: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    reportedUser: { type: Schema.Types.ObjectId, ref: 'User' },
    group: { type: Schema.Types.ObjectId, ref: 'Group' },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    note: { type: String, maxlength: 1000 },
    evidence: {
      type: [{ messageId: String, sentAt: Date, plaintext: { type: String, maxlength: 4000 }, _id: false }],
      default: [],
      validate: [(a: unknown[]) => a.length <= 10, 'max 10 evidence items'],
    },
    status: { type: String, enum: ['open', 'reviewing', 'closed'], default: 'open' },
  },
  { timestamps: true },
);

reportSchema.index({ status: 1, createdAt: -1 });
reportSchema.index({ reportedUser: 1 });

export const Report = model('Report', reportSchema);
