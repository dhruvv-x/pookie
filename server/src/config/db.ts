import mongoose from 'mongoose';
import { env } from './env';

export async function connectDB() {
  if (!env.mongoUri) throw new Error('MONGO_URI missing in .env');
  await mongoose.connect(env.mongoUri);
  console.log('MongoDB connected');
}