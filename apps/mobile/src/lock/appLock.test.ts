import { describe, expect, it } from 'vitest';
import { createMemoryStore } from '../lib/kvStore';
import {
  APP_LOCK_KEY,
  AppLockController,
  parseSetting,
  type LockAuthResult,
  type LockAvailability,
  type LockPlatform,
} from './appLock';

function setup(opts: { stored?: unknown; availability?: LockAvailability } = {}) {
  const store = createMemoryStore(opts.stored === undefined ? {} : { [APP_LOCK_KEY]: JSON.stringify(opts.stored) });
  const clock = { t: 1_000_000 };
  const prompts: string[] = [];
  const env = { availability: opts.availability ?? ('available' as LockAvailability), result: { success: true } as LockAuthResult };
  const platform: LockPlatform = {
    availability: async () => env.availability,
    authenticate: async (msg) => {
      prompts.push(msg);
      return env.result;
    },
    now: () => clock.t,
  };
  const lock = new AppLockController(store, platform);
  return { lock, store, clock, prompts, env };
}

describe('parseSetting', () => {
  it('defaults when missing or malformed', () => {
    expect(parseSetting(null)).toEqual({ enabled: false, timeoutSec: 60 });
    expect(parseSetting('not json')).toEqual({ enabled: false, timeoutSec: 60 });
    expect(parseSetting('null')).toEqual({ enabled: false, timeoutSec: 60 });
    expect(parseSetting('"x"')).toEqual({ enabled: false, timeoutSec: 60 });
  });
  it('only accepts enabled === true and known timeouts', () => {
    expect(parseSetting('{"enabled":"yes","timeoutSec":0}')).toEqual({ enabled: false, timeoutSec: 0 });
    expect(parseSetting('{"enabled":true,"timeoutSec":999}')).toEqual({ enabled: true, timeoutSec: 60 });
    expect(parseSetting('{"enabled":true,"timeoutSec":300}')).toEqual({ enabled: true, timeoutSec: 300 });
  });
});

describe('AppLockController', () => {
  it('stays covered until the setting is loaded, then opens when the lock is off', async () => {
    const { lock } = setup();
    expect(lock.getState()).toMatchObject({ loaded: false, covered: true });
    await lock.load();
    expect(lock.getState()).toMatchObject({ loaded: true, enabled: false, locked: false, covered: false });
  });

  it('starts locked on a cold start when the lock is on', async () => {
    const { lock } = setup({ stored: { enabled: true, timeoutSec: 60 } });
    await lock.load();
    expect(lock.getState()).toMatchObject({ enabled: true, locked: true, lockEpoch: 1 });
  });

  it('unlock succeeds only after a successful prompt', async () => {
    const { lock, env, prompts } = setup({ stored: { enabled: true, timeoutSec: 60 } });
    await lock.load();
    env.result = { success: false, reason: 'user_cancel' };
    expect(await lock.unlock()).toBe(false);
    expect(lock.getState().locked).toBe(true);
    env.result = { success: true };
    expect(await lock.unlock()).toBe(true);
    expect(lock.getState()).toMatchObject({ locked: false, covered: false, authenticating: false });
    expect(prompts).toEqual(['Unlock POOKIE', 'Unlock POOKIE']);
  });

  it('a throwing platform counts as a failed unlock', async () => {
    const store = createMemoryStore({ [APP_LOCK_KEY]: JSON.stringify({ enabled: true, timeoutSec: 0 }) });
    const lock = new AppLockController(store, {
      availability: async () => 'available',
      authenticate: async () => {
        throw new Error('boom');
      },
      now: () => 0,
    });
    await lock.load();
    expect(await lock.unlock()).toBe(false);
    expect(lock.getState()).toMatchObject({ locked: true, authenticating: false });
  });

  it('does not run two prompts at once', async () => {
    const { lock } = setup({ stored: { enabled: true, timeoutSec: 60 } });
    await lock.load();
    const [a, b] = await Promise.all([lock.unlock(), lock.unlock()]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it('locks on return only after the timeout, measured from the background event', async () => {
    const { lock, clock } = setup({ stored: { enabled: true, timeoutSec: 60 } });
    await lock.load();
    await lock.unlock();
    clock.t += 5000; // leave the settle window of the prompt
    lock.onAppState('inactive');
    expect(lock.getState()).toMatchObject({ covered: true, locked: false });
    lock.onAppState('background');
    clock.t += 30_000;
    lock.onAppState('active');
    expect(lock.getState()).toMatchObject({ covered: false, locked: false });
    lock.onAppState('background');
    clock.t += 60_000;
    lock.onAppState('active');
    expect(lock.getState()).toMatchObject({ covered: false, locked: true });
  });

  it('inactive alone (permission dialog, Control Center) never starts the clock', async () => {
    const { lock, clock } = setup({ stored: { enabled: true, timeoutSec: 0 } });
    await lock.load();
    await lock.unlock();
    clock.t += 5000;
    lock.onAppState('inactive');
    clock.t += 600_000;
    lock.onAppState('active');
    expect(lock.getState()).toMatchObject({ locked: false, covered: false });
  });

  it('timeout 0 locks on every return from the background', async () => {
    const { lock, clock } = setup({ stored: { enabled: true, timeoutSec: 0 } });
    await lock.load();
    await lock.unlock();
    clock.t += 5000;
    lock.onAppState('background');
    clock.t += 1;
    lock.onAppState('active');
    expect(lock.getState().locked).toBe(true);
    expect(lock.getState().lockEpoch).toBe(2);
  });

  it('app-state events during or right after our own prompt cannot re-lock the app', async () => {
    const { lock, clock } = setup({ stored: { enabled: true, timeoutSec: 0 } });
    await lock.load();
    const pending = lock.unlock();
    lock.onAppState('background'); // ignored: prompt is on screen
    lock.onAppState('active');
    await pending;
    expect(lock.getState().locked).toBe(false);
    clock.t += 200;
    lock.onAppState('background'); // late event inside the settle window
    clock.t += 100;
    lock.onAppState('active');
    expect(lock.getState().locked).toBe(false);
  });

  it('ignores app-state changes while the lock is off', async () => {
    const { lock, clock } = setup();
    await lock.load();
    lock.onAppState('background');
    clock.t += 999_999;
    lock.onAppState('active');
    expect(lock.getState()).toMatchObject({ locked: false, covered: false });
  });

  describe('enable / disable', () => {
    it('refuses without hardware or enrolment and does not save anything', async () => {
      for (const availability of ['no_hardware', 'not_enrolled'] as const) {
        const { lock, store, prompts } = setup({ availability });
        expect(await lock.enable()).toEqual({ ok: false, reason: availability });
        expect(prompts).toEqual([]);
        expect(await store.get(APP_LOCK_KEY)).toBeNull();
        expect(lock.getState().enabled).toBe(false);
      }
    });

    it('needs one successful prompt, then saves and does not lock the settings screen', async () => {
      const { lock, store, env, prompts } = setup();
      env.result = { success: false, reason: 'user_cancel' };
      expect(await lock.enable()).toEqual({ ok: false, reason: 'auth_failed' });
      expect(await store.get(APP_LOCK_KEY)).toBeNull();
      env.result = { success: true };
      expect(await lock.enable()).toEqual({ ok: true });
      expect(prompts).toEqual(['Turn on app lock', 'Turn on app lock']);
      expect(JSON.parse((await store.get(APP_LOCK_KEY))!)).toEqual({ enabled: true, timeoutSec: 60 });
      expect(lock.getState()).toMatchObject({ enabled: true, locked: false });
    });

    it('disable needs a successful prompt', async () => {
      const { lock, store, env } = setup({ stored: { enabled: true, timeoutSec: 300 } });
      await lock.load();
      await lock.unlock();
      env.result = { success: false, reason: 'user_cancel' };
      expect(await lock.disable()).toBe(false);
      expect(lock.getState().enabled).toBe(true);
      env.result = { success: true };
      expect(await lock.disable()).toBe(true);
      expect(JSON.parse((await store.get(APP_LOCK_KEY))!)).toEqual({ enabled: false, timeoutSec: 300 });
      expect(lock.getState()).toMatchObject({ enabled: false, locked: false });
    });

    it('timeout changes are saved without a prompt', async () => {
      const { lock, store, prompts } = setup({ stored: { enabled: true, timeoutSec: 60 } });
      await lock.setTimeout(300);
      expect(prompts).toEqual([]);
      expect(JSON.parse((await store.get(APP_LOCK_KEY))!)).toEqual({ enabled: true, timeoutSec: 300 });
      expect(lock.getState().timeoutSec).toBe(300);
    });
  });

  it('reset (sign-out) deletes the setting and opens the app', async () => {
    const { lock, store } = setup({ stored: { enabled: true, timeoutSec: 0 } });
    await lock.load();
    expect(lock.getState().locked).toBe(true);
    await lock.reset();
    expect(await store.get(APP_LOCK_KEY)).toBeNull();
    expect(lock.getState()).toMatchObject({ enabled: false, locked: false, covered: false, timeoutSec: 60 });
  });

  it('notifies subscribers and supports unsubscribe', async () => {
    const { lock } = setup({ stored: { enabled: true, timeoutSec: 60 } });
    let calls = 0;
    const off = lock.subscribe(() => {
      calls += 1;
    });
    await lock.load();
    expect(calls).toBeGreaterThan(0);
    off();
    const before = calls;
    await lock.unlock();
    expect(calls).toBe(before);
  });
});
