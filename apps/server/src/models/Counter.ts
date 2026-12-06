import { Schema, model } from 'mongoose';
import type { Types } from 'mongoose';

const counterSchema = new Schema({
  _id: { type: String, required: true },
  value: { type: Number, required: true, default: 0 },
});

export const Counter = model('Counter', counterSchema);

/** Next monotonic inbox sequence number for a user (atomic). */
export async function nextInboxSeq(owner: Types.ObjectId | string): Promise<number> {
  const doc = await Counter.findOneAndUpdate(
    { _id: `inbox:${String(owner)}` },
    { $inc: { value: 1 } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return doc!.value;
}
