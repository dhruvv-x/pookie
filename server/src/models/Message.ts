import { Schema, model, Types } from 'mongoose';

const messageSchema = new Schema(
  {
    sender: { type: Types.ObjectId, ref: 'User', required: true, index: true },
    receiver: { type: Types.ObjectId, ref: 'User', required: true, index: true },
    ciphertext: { type: String, required: true },
    nonce: { type: String, required: true },
    type: { type: String, enum: ['text', 'image'], default: 'text' },
    status: { type: String, enum: ['sent', 'delivered', 'read'], default: 'sent' },
    clientId: { type: String, required: true },
  },
  { timestamps: true }
);

messageSchema.index({ sender: 1, receiver: 1, createdAt: -1 });
messageSchema.index({ sender: 1, clientId: 1 }, { unique: true });

export const Message = model('Message', messageSchema);