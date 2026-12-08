import { Schema, model } from 'mongoose';
import { MESSAGE_CLASSES, SCHEDULE_STATUSES } from '@pookie/shared';

/**
 * Ciphertext created on the device at schedule time. The server only stores
 * and releases it (BullMQ) at `scheduledFor`. Edit = replace payload; cancel
 * = status 'cancelled'. Group edge case is documented in docs/PROTOCOL.md.
 */
const scheduledEnvelopeSchema = new Schema(
  {
    deviceId: { type: String, required: true },
    prekeyId: { type: Number },
    ephemeralPublicKey: { type: String, required: true },
    nonce: { type: String, required: true },
    ciphertext: { type: String, required: true },
  },
  { _id: false },
);

const scheduledMessageSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    senderDevice: { type: String, required: true },
    clientId: { type: String, required: true },
    kind: { type: String, enum: ['direct', 'group'], required: true },
    to: { type: Schema.Types.ObjectId, ref: 'User' },
    group: { type: Schema.Types.ObjectId, ref: 'Group' },
    class: { type: String, enum: MESSAGE_CLASSES, required: true },
    envelopes: { type: [scheduledEnvelopeSchema], default: undefined },
    groupPayload: { type: Schema.Types.Mixed },
    /** group only: sender-key epoch the ciphertext was made under */
    senderKeyEpoch: { type: Number },
    expiresInSeconds: { type: Number },
    scheduledFor: { type: Date, required: true },
    /** release attempts that failed for a temporary reason */
    attempts: { type: Number, default: 0 },
    /** lease: a worker that claimed the item owns it until this time (crash safe, the send is idempotent) */
    lockedUntil: { type: Date },
    status: { type: String, enum: SCHEDULE_STATUSES, default: 'pending' },
    /** BullMQ job id, so edit/cancel can remove or replace the job */
    jobId: { type: String },
    sentAt: { type: Date },
    failureReason: { type: String },
  },
  { timestamps: true },
);

scheduledMessageSchema.index({ owner: 1, clientId: 1 }, { unique: true });
scheduledMessageSchema.index({ status: 1, scheduledFor: 1 });

export const ScheduledMessage = model('ScheduledMessage', scheduledMessageSchema);
