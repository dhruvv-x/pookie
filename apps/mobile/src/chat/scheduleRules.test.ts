import { describe, expect, it } from 'vitest';
import {
  checkScheduleWindow,
  decideScheduleOutcome,
  scheduleFailureText,
  schedulePresets,
  scheduleWindowMessage,
  sentTimeFor,
} from './scheduleRules';

const NOW = new Date('2026-12-08T10:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe('checkScheduleWindow', () => {
  it('rejects an invalid date', () => {
    expect(checkScheduleWindow(NOW, new Date('nope'))).toBe('invalid');
  });
  it('rejects less than 30 seconds ahead (and the past)', () => {
    expect(checkScheduleWindow(NOW, at(29_999))).toBe('too_soon');
    expect(checkScheduleWindow(NOW, at(-1000))).toBe('too_soon');
  });
  it('accepts exactly 30 seconds and exactly 30 days', () => {
    expect(checkScheduleWindow(NOW, at(30_000))).toBeNull();
    expect(checkScheduleWindow(NOW, at(30 * 86_400_000))).toBeNull();
  });
  it('rejects more than 30 days ahead', () => {
    expect(checkScheduleWindow(NOW, at(30 * 86_400_000 + 1))).toBe('too_far');
  });
  it('has a text for every error', () => {
    for (const e of ['invalid', 'too_soon', 'too_far'] as const) expect(scheduleWindowMessage(e).length).toBeGreaterThan(5);
  });
});

describe('decideScheduleOutcome', () => {
  it('sent becomes a message, with or without a time', () => {
    expect(decideScheduleOutcome({ status: 'sent' })).toEqual({ type: 'materialize' });
    expect(decideScheduleOutcome({ status: 'sent', sentAt: '2026-12-08T10:05:00.000Z' })).toEqual({
      type: 'materialize',
      sentAt: '2026-12-08T10:05:00.000Z',
    });
  });
  it('failed keeps the reason', () => {
    expect(decideScheduleOutcome({ status: 'failed', failureReason: 'epoch_changed' })).toEqual({
      type: 'fail',
      reason: 'epoch_changed',
    });
    expect(decideScheduleOutcome({ status: 'failed' })).toEqual({ type: 'fail', reason: 'unknown' });
  });
  it('cancelled deletes, pending keeps', () => {
    expect(decideScheduleOutcome({ status: 'cancelled' })).toEqual({ type: 'delete' });
    expect(decideScheduleOutcome({ status: 'pending' })).toEqual({ type: 'keep' });
  });
});

describe('scheduleFailureText', () => {
  it('knows the server reasons and falls back for unknown ones', () => {
    expect(scheduleFailureText('epoch_changed')).toMatch(/group members/i);
    expect(scheduleFailureText('device_set_changed')).toMatch(/devices/i);
    expect(scheduleFailureText('something_new')).toMatch(/could not be sent/i);
    expect(scheduleFailureText(null)).toMatch(/could not be sent/i);
  });
});

describe('sentTimeFor', () => {
  it('uses the server time when valid, else now', () => {
    expect(sentTimeFor({ sentAt: '2026-12-08T10:05:00Z' }, 'NOW')).toBe('2026-12-08T10:05:00.000Z');
    expect(sentTimeFor({ sentAt: 'garbage' }, 'NOW')).toBe('NOW');
    expect(sentTimeFor({}, 'NOW')).toBe('NOW');
  });
});

describe('schedulePresets', () => {
  it('only offers times inside the window, at least 5 minutes ahead (except "in 1 hour")', () => {
    const now = new Date(2026, 11, 8, 20, 58, 0); // local 8:58 PM: "Today 9 PM" is too close
    const presets = schedulePresets(now);
    expect(presets.some((p) => p.key === 'tonight')).toBe(false);
    for (const p of presets) expect(checkScheduleWindow(now, p.date)).toBeNull();
    expect(presets.map((p) => p.key)).toEqual(['in1h', 'tomorrow9', 'tomorrow18', 'week']);
  });
  it('offers tonight when it is far enough away, at the stated local hour', () => {
    const now = new Date(2026, 11, 8, 10, 0, 0);
    const presets = schedulePresets(now);
    const tonight = presets.find((p) => p.key === 'tonight');
    expect(tonight?.date.getHours()).toBe(21);
    expect(presets.find((p) => p.key === 'tomorrow9')?.date.getHours()).toBe(9);
    expect(presets.find((p) => p.key === 'tomorrow9')?.date.getDate()).toBe(9);
  });
});
