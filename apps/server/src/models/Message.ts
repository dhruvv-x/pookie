import { Schema, model } from 'mongoose';
import { DELIVERY_STATUSES, MESSAGE_CLASSES, MESSAGE_KINDS } from '@pookie/shared';

/**
 * One document = one entry in ONE user's inbox ("fan-out on write").
 * A 1:1 message creates two entries: the recipient's, and the sender's own
 * (so the sender's other devices receive it). `seq` is monotonic per `owner`
 * and is the sync cursor: "give me everything after seq N".
 * Content is opaque ciphertext. See docs/PROTOCOL.md for what is visible.
 */
const envelopeSchema = new Schema(
  {
    deviceId: { type: String, required: true },
    /** set: encrypted to the device's signed prekey with this id (section 26) */
    prekeyId: { type: Number },
    ephemeralPublicKey: { type: String, required: true },
    nonce: { type: String, required: true },
    ciphertext: { type: String, required: true },
  },
  { _id: false },
);

const groupPayloadSchema = new Schema(
  {
    senderKeyEpoch: { type: Number, required: true },
    chainIndex: { type: Number, required: true },
    nonce: { type: String, required: true },
    ciphertext: { type: String, required: true },
    signature: { type: String, required: true },
  },
  { _id: false },
);

const messageSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    seq: { type: Number, required: true },
    /** shared by all copies of one logical message */
    messageId: { type: String, required: true },
    sender: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    senderDevice: { type: String, required: true },
    /** "d:<idA>:<idB>" (ids sorted) or "g:<groupId>" */
    conversationId: { type: String, required: true },
    kind: { type: String, enum: MESSAGE_KINDS, required: true },
    class: { type: String, enum: MESSAGE_CLASSES, required: true },
    clientId: { type: String, required: true },
    envelopes: { type: [envelopeSchema], default: undefined },
    groupPayload: { type: groupPayloadSchema, default: undefined },
    /** delivery state as seen by the SENDER, stored on the recipient's copy */
    status: { type: String, enum: DELIVERY_STATUSES, default: 'sent' },
    deliveredAt: { type: Date },
    readAt: { type: Date },
    /** disappearing timer OR undelivered-retention deadline; Mongo TTL deletes it */
    expiresAt: { type: Date },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

messageSchema.pre('validate', function (next) {
  if (this.kind === 'direct' && (!this.envelopes || this.envelopes.length === 0)) {
    return next(new Error('direct message requires envelopes'));
  }
  if (this.kind === 'group' && !this.groupPayload) {
    return next(new Error('group message requires groupPayload'));
  }
  next();
});

messageSchema.index({ owner: 1, seq: 1 }, { unique: true });
// Idempotent retries: same sender + clientId can only land once per inbox.
messageSchema.index({ owner: 1, sender: 1, clientId: 1 }, { unique: true });
messageSchema.index({ owner: 1, conversationId: 1, seq: -1 });
messageSchema.index({ messageId: 1 });
messageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Message = model('Message', messageSchema);
