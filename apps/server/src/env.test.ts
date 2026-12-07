import { describe, expect, it } from 'vitest';
import { parseEnv } from './config/env';

const valid = {
  MONGO_URI: 'mongodb://127.0.0.1:27017/pookie',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_ACCESS_SECRET: 'a'.repeat(40),
  CORS_ORIGINS: 'http://localhost:8081, https://app.example.com',
};

describe('parseEnv', () => {
  it('parses a valid config and applies defaults', () => {
    const env = parseEnv(valid);
    expect(env.PORT).toBe(5000);
    expect(env.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:8081', 'https://app.example.com']);
    expect(env.S3_BUCKET).toBeUndefined();
    expect(env.GOOGLE_WEB_CLIENT_ID).toBeUndefined();
  });

  it('push settings: enabled by default, can be switched off, empty access token means none', () => {
    expect(parseEnv(valid).PUSH_ENABLED).toBe(true);
    expect(parseEnv({ ...valid, PUSH_ENABLED: 'false' }).PUSH_ENABLED).toBe(false);
    expect(parseEnv({ ...valid, EXPO_ACCESS_TOKEN: '' }).EXPO_ACCESS_TOKEN).toBeUndefined();
    expect(() => parseEnv({ ...valid, PUSH_ENABLED: 'maybe' })).toThrow(/PUSH_ENABLED/);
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

  it('still accepts an old Phase 1 .env that has PHONE_HASH_PEPPER (it is ignored)', () => {
    const env = parseEnv({ ...valid, PHONE_HASH_PEPPER: 'b'.repeat(40) });
    expect('PHONE_HASH_PEPPER' in env).toBe(false);
  });

  it('requires GOOGLE_WEB_CLIENT_ID only in production', () => {
    expect(() => parseEnv({ ...valid, NODE_ENV: 'production' })).toThrow(/GOOGLE_WEB_CLIENT_ID/);
    const env = parseEnv({
      ...valid,
      NODE_ENV: 'production',
      GOOGLE_WEB_CLIENT_ID: 'web-123.apps.googleusercontent.com',
      GOOGLE_ANDROID_CLIENT_ID: 'android-123.apps.googleusercontent.com',
    });
    expect(env.GOOGLE_WEB_CLIENT_ID).toContain('web-123');
    expect(env.GOOGLE_ANDROID_CLIENT_ID).toContain('android-123');
  });
});
