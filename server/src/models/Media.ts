import { Schema, model, Types } from "mongoose";

const MediaSchema = new Schema(
  {
    owner: { type: Types.ObjectId, ref: "User", required: true, index: true },
    data: { type: Buffer, required: true }, // encrypted bytes only
    size: { type: Number, required: true },
  },
  { timestamps: true }
);

export const Media = model("Media", MediaSchema);