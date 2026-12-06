import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { getEnv } from '../config/env';
import { logger } from '../config/logger';
import { AppError } from '../utils/errors';

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'Not found', code: 'not_found' });
};

/** Central error handler. Never leaks stack traces or internals in production. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (res.headersSent) return;

  if (err instanceof AppError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: 'Invalid input', code: 'bad_request' });
    return;
  }
  if (typeof err === 'object' && err !== null && (err as { type?: string }).type === 'entity.too.large') {
    res.status(413).json({ error: 'Payload too large', code: 'too_large' });
    return;
  }
  if (typeof err === 'object' && err !== null && (err as { type?: string }).type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Malformed JSON', code: 'bad_request' });
    return;
  }

  logger.error({ err: (err as Error)?.message, stack: (err as Error)?.stack, path: req.path }, 'unhandled error');
  const body: { error: string; code: string; detail?: string } = {
    error: 'Internal server error',
    code: 'internal',
  };
  if (getEnv().NODE_ENV !== 'production') body.detail = (err as Error)?.message;
  res.status(500).json(body);
};
