import pino from 'pino';
import { getEnv } from './env';

/**
 * Structured logger. NEVER log request bodies or message fields:
 * the redact list is a safety net, not a licence to log payloads.
 */
export const logger = pino({
  level: getEnv().NODE_ENV === 'test' ? 'silent' : getEnv().NODE_ENV === 'production' ? 'info' : 'debug',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      '*.ciphertext',
      '*.envelopes',
      '*.payload',
      '*.token',
      '*.refreshToken',
    ],
    censor: '[redacted]',
  },
});
