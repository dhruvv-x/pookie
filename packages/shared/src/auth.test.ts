import { describe, expect, it } from 'vitest';
import {
  emailSchema,
  googleLoginSchema,
  loginSchema,
  passwordSchema,
  refreshSchema,
  registerSchema,
} from './auth';
import { utf8ByteLength } from './text';

const key32 = Buffer.alloc(32, 1).toString('base64');
const sig64 = Buffer.alloc(64, 3).toString('base64');
const device = {
  deviceId: '123e4567-e89b-42d3-a456-426614174000',
  name: 'Pixel',
  platform: 'android',
  identityKey: key32,
  signingKey: key32,
  identityKeySignature: sig64,
};

describe('auth schemas', () => {
  it('normalises email (trim + lowercase) and rejects junk', () => {
    expect(emailSchema.parse('  Dhruv@Example.COM ')).toBe('dhruv@example.com');
    expect(emailSchema.safeParse('not-an-email').success).toBe(false);
    expect(emailSchema.safeParse('a'.repeat(250) + '@x.com').success).toBe(false);
  });

  it('enforces password length in characters and bytes', () => {
    expect(passwordSchema.safeParse('short').success).toBe(false);
    expect(passwordSchema.safeParse('longenough1').success).toBe(true);
    // 30 emoji = 120 bytes: under 128 chars but over bcrypt's 72-byte limit
    expect(passwordSchema.safeParse('😀'.repeat(30)).success).toBe(false);
    expect(utf8ByteLength('aé€😀')).toBe(1 + 2 + 3 + 4);
  });

  it('register needs email, password, name and a device', () => {
    const body = { email: 'a@b.co', password: 'longenough1', displayName: ' Dhruv ', device };
    const parsed = registerSchema.parse(body);
    expect(parsed.displayName).toBe('Dhruv');
    expect(registerSchema.safeParse({ ...body, displayName: '   ' }).success).toBe(false);
    expect(registerSchema.safeParse({ ...body, device: undefined }).success).toBe(false);
  });

  it('login does not apply password strength rules', () => {
    expect(loginSchema.safeParse({ email: 'a@b.co', password: 'x', device }).success).toBe(true);
    expect(loginSchema.safeParse({ email: 'a@b.co', password: '', device }).success).toBe(false);
  });

  it('google and refresh bodies are validated', () => {
    expect(googleLoginSchema.safeParse({ idToken: 'x'.repeat(30), device }).success).toBe(true);
    expect(googleLoginSchema.safeParse({ idToken: 'short', device }).success).toBe(false);
    expect(refreshSchema.safeParse({ refreshToken: 'x'.repeat(43) }).success).toBe(true);
    expect(refreshSchema.safeParse({}).success).toBe(false);
  });
});
