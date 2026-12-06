import { describe, expect, it } from 'vitest';
import { parseEnv } from './config/env';

const valid = {
  MONGO_URI: 'mongodb://127.0.0.1:27017/pookie',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_ACCESS_SECRET: 'a'.repeat(40),
  PHONE_HASH_PEPPER: 'b'.repeat(40),
  CORS_ORIGINS: 'http://localhost:8081, https://app.example.com',
};

describe('parseEnv', () => {
  it('parses a valid config and applies defaults', () => {
    const env = parseEnv(valid);
    expect(env.PORT).toBe(5000);
    expect(env.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:8081', 'https://app.example.com']);
    expect(env.S3_BUCKET).toBeUndefined();
  });

  it('refuses to start without required secrets', () => {
    expect(() => parseEnv({ ...valid, JWT_ACCESS_SECRET: undefined })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => parseEnv({ ...valid, MONGO_URI: '' })).toThrow(/MONGO_URI/);
    expect(() => parseEnv({})).toThrow(/Invalid environment/);
  });

  it('rejects the old insecure default secret', () => {
    expect(() => parseEnv({ ...valid, JWT_ACCESS_SECRET: 'dev_secret' })).toThrow(/at least 32/);
  });

  it('rejects wildcard or malformed CORS origins', () => {
    expect(() => parseEnv({ ...valid, CORS_ORIGINS: '*' })).toThrow(/must not contain/);
    expect(() => parseEnv({ ...valid, CORS_ORIGINS: 'https://a.com/path' })).toThrow(/entries must look like/);
  });

  it('treats blank optional values as undefined', () => {
    expect(parseEnv({ ...valid, S3_BUCKET: '  ' }).S3_BUCKET).toBeUndefined();
  });
});
