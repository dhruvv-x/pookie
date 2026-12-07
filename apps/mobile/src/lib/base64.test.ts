import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { base64ToBytes, bytesToBase64 } from './base64';

describe('base64', () => {
  it('matches the known vectors (with padding)', () => {
    const enc = (s: string) => bytesToBase64(new TextEncoder().encode(s));
    expect(enc('')).toBe('');
    expect(enc('M')).toBe('TQ==');
    expect(enc('Ma')).toBe('TWE=');
    expect(enc('Man')).toBe('TWFu');
  });

  it('matches Buffer for random data of every length and round-trips', () => {
    for (let len = 0; len < 100; len++) {
      const data = new Uint8Array(randomBytes(len));
      const b64 = bytesToBase64(data);
      expect(b64).toBe(Buffer.from(data).toString('base64'));
      expect(Array.from(base64ToBytes(b64))).toEqual(Array.from(data));
    }
  });

  it('rejects malformed input', () => {
    expect(() => base64ToBytes('abc')).toThrow();
    expect(() => base64ToBytes('ab*d')).toThrow();
    expect(() => base64ToBytes('a===')).toThrow();
  });
});
