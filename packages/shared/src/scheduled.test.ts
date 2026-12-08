import { describe, expect, it } from 'vitest';
import { SCHEDULE_FAILURE_REASONS, scheduleMessageSchema } from './scheduled';

const env = {
  deviceId: '11111111-1111-4111-8111-111111111111',
  ephemeralPublicKey: Buffer.alloc(32, 1).toString('base64'),
  nonce: Buffer.alloc(24, 2).toString('base64'),
  ciphertext: Buffer.from('x').toString('base64'),
};
const when = '2026-01-01T10:00:00.000Z';

describe('scheduleMessageSchema', () => {
  it('accepts a direct and a group message', () => {
    expect(
      scheduleMessageSchema.safeParse({ kind: 'direct', clientId: 'client-id-1', to: 'a'.repeat(24), class: 'text', envelopes: [env], scheduledFor: when })
        .success,
    ).toBe(true);
    expect(
      scheduleMessageSchema.safeParse({
        kind: 'group',
        clientId: 'client-id-2',
        groupId: 'b'.repeat(24),
        class: 'media',
        payload: {
          senderKeyEpoch: 0,
          chainIndex: 0,
          nonce: Buffer.alloc(24, 1).toString('base64'),
          ciphertext: 'eA==',
          signature: Buffer.alloc(64, 2).toString('base64'),
        },
        scheduledFor: when,
      }).success,
    ).toBe(true);
  });

  it('rejects control messages, missing envelopes, bad times and unknown kinds', () => {
    const base = { kind: 'direct', clientId: 'client-id-1', to: 'a'.repeat(24), class: 'text', envelopes: [env], scheduledFor: when };
    expect(scheduleMessageSchema.safeParse({ ...base, class: 'control' }).success).toBe(false);
    expect(scheduleMessageSchema.safeParse({ ...base, envelopes: [] }).success).toBe(false);
    expect(scheduleMessageSchema.safeParse({ ...base, scheduledFor: 'tomorrow' }).success).toBe(false);
    expect(scheduleMessageSchema.safeParse({ ...base, kind: 'broadcast' }).success).toBe(false);
    expect(SCHEDULE_FAILURE_REASONS).toContain('device_set_changed');
  });
});
