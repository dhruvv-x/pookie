import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/errors';
import { describeError } from './errorMessages';
import { formatLastSeen } from './time';

describe('describeError', () => {
  it('maps known codes', () => {
    expect(describeError(new ApiError(401, 'invalid_credentials', 'x'))).toMatch(/Wrong email or password/);
    expect(describeError(new ApiError(409, 'email_taken', 'x'))).toMatch(/already registered/);
    expect(describeError(new ApiError(0, 'network', 'x'))).toMatch(/Cannot reach the server/);
    expect(describeError(new ApiError(429, 'rate_limited', 'x'))).toMatch(/Too many attempts/);
  });
  it('never leaks raw details for unknown errors', () => {
    expect(describeError(new ApiError(500, 'internal', 'stack trace here'))).toBe('Something went wrong. Please try again.');
    expect(describeError(new Error('secret detail'))).toBe('Something went wrong. Please try again.');
  });
});

describe('formatLastSeen', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  it('formats relative times', () => {
    expect(formatLastSeen('2026-12-06T11:59:40Z', now)).toBe('just now');
    expect(formatLastSeen('2026-12-06T11:55:00Z', now)).toBe('5 min ago');
    expect(formatLastSeen('2026-12-06T09:00:00Z', now)).toBe('3 h ago');
    expect(formatLastSeen('2026-12-04T12:00:00Z', now)).toBe('2 d ago');
    expect(formatLastSeen('garbage', now)).toBe('unknown');
  });
});
