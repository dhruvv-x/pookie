import express from 'express';
import http from 'http';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { env } from './config/env';
import { connectDB } from './config/db';
import authRoutes from './routes/auth.routes';
import usersRoutes from './routes/users.routes';
import messagesRoutes from './routes/messages.routes';
import mediaRoutes from './routes/media.routes';
import { initSockets } from './sockets';

const app = express();
app.use(helmet());
app.use(cors({ origin: env.clientOrigin }));
app.use('/api/media', mediaRoutes);
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({ ok: true, app: 'POOKIE' });
});

app.use('/api/auth', rateLimit({ windowMs: 60_000, max: 30 }), authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/messages', messagesRoutes);

const server = http.createServer(app);
initSockets(server);

async function start() {
  await connectDB();
  server.listen(env.port, () => console.log(`POOKIE server on :${env.port}`));
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});