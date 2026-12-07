import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createReceiveChain,
  createSendChain,
  ratchetReceive,
  ratchetSend,
  SenderKeyError,
  type Hmac,
  type ReceiveChain,
  type SendChain,
} from './senderKeyChain';

const hmac: Hmac = (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest());
const hex = (u: Uint8Array): string => Buffer.from(u).toString('hex');
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof SenderKeyError ? e.code : 'other';
  }
  return undefined;
};

/** Sender produces `n` message keys; returns them with the final chain. */
function send(chain: SendChain, n: number): { keys: { index: number; key: Uint8Array }[]; chain: SendChain } {
  const keys: { index: number; key: Uint8Array }[] = [];
  let c = chain;
  for (let i = 0; i < n; i++) {
    const r = ratchetSend(c, hmac);
    keys.push({ index: r.index, key: r.messageKey });
    c = r.chain;
  }
  return { keys, chain: c };
}

const ck0 = (): Uint8Array => new Uint8Array(randomBytes(32));

describe('sender chain', () => {
  it('matches the specified derivation (MK = HMAC(CK,0x01), CK+1 = HMAC(CK,0x02))', () => {
    const ck = ck0();
    const chain = createSendChain(0, ck);
    const r = ratchetSend(chain, hmac);
    expect(hex(r.messageKey)).toBe(hex(hmac(ck, Uint8Array.of(1))));
    expect(hex(r.chain.chainKey)).toBe(hex(hmac(ck, Uint8Array.of(2))));
    expect(r.index).toBe(0);
    expect(r.chain.index).toBe(1);
  });

  it('gives a different key for every message and does not mutate the old state', () => {
    const chain = createSendChain(0, ck0());
    const before = hex(chain.chainKey);
    const { keys } = send(chain, 5);
    expect(new Set(keys.map((k) => hex(k.key))).size).toBe(5);
    expect(hex(chain.chainKey)).toBe(before);
    expect(chain.index).toBe(0);
  });

  it('rejects a chain key that is not 32 bytes', () => {
    expect(code(() => createSendChain(0, new Uint8Array(16)))).toBe('bad_key');
    expect(code(() => createReceiveChain(0, 0, new Uint8Array(31)))).toBe('bad_key');
  });
});

describe('receive chain', () => {
  it('stays in sync with the sender, in order', () => {
    const key = ck0();
    const { keys } = send(createSendChain(1, key), 4);
    let rc = createReceiveChain(1, 0, key);
    for (const k of keys) {
      const r = ratchetReceive(rc, k.index, hmac);
      expect(hex(r.messageKey)).toBe(hex(k.key));
      rc = r.chain;
    }
    expect(rc.nextIndex).toBe(4);
    expect(rc.skipped.size).toBe(0);
  });

  it('handles out-of-order delivery: 2, then 0, then 1', () => {
    const key = ck0();
    const { keys } = send(createSendChain(0, key), 3);
    let rc: ReceiveChain = createReceiveChain(0, 0, key);
    const r2 = ratchetReceive(rc, 2, hmac);
    expect(hex(r2.messageKey)).toBe(hex(keys[2]!.key));
    expect(r2.chain.skipped.size).toBe(2);
    rc = r2.chain;
    const r0 = ratchetReceive(rc, 0, hmac);
    expect(hex(r0.messageKey)).toBe(hex(keys[0]!.key));
    const r1 = ratchetReceive(r0.chain, 1, hmac);
    expect(hex(r1.messageKey)).toBe(hex(keys[1]!.key));
    expect(r1.chain.skipped.size).toBe(0);
  });

  it('a message key can be used only once (replay is rejected)', () => {
    const key = ck0();
    const rc = createReceiveChain(0, 0, key);
    const first = ratchetReceive(rc, 0, hmac);
    expect(code(() => ratchetReceive(first.chain, 0, hmac))).toBe('replay');
    // late message used once, then replayed
    const jump = ratchetReceive(first.chain, 3, hmac);
    const late = ratchetReceive(jump.chain, 1, hmac);
    expect(code(() => ratchetReceive(late.chain, 1, hmac))).toBe('replay');
  });

  it('rejects a gap larger than the skip window and leaves the state unchanged', () => {
    const rc = createReceiveChain(0, 0, ck0());
    expect(code(() => ratchetReceive(rc, 10, hmac, 5))).toBe('too_far');
    expect(code(() => ratchetReceive(rc, 5, hmac, 5))).toBeUndefined();
    expect(rc.nextIndex).toBe(0);
    expect(rc.skipped.size).toBe(0);
  });

  it('keeps the skipped window bounded and evicts the oldest keys', () => {
    const key = ck0();
    const { keys } = send(createSendChain(0, key), 9);
    // first jump 0 -> 4 stores 0..3, second jump 5 -> 8 stores 5..7: 7 keys, the window is 4
    const first = ratchetReceive(createReceiveChain(0, 0, key), 4, hmac, 4);
    expect(first.chain.skipped.size).toBe(4);
    const second = ratchetReceive(first.chain, 8, hmac, 4);
    expect(second.chain.skipped.size).toBe(4);
    expect([...second.chain.skipped.keys()].sort((a, b) => a - b)).toEqual([3, 5, 6, 7]);
    // an evicted index can no longer be opened
    expect(code(() => ratchetReceive(second.chain, 1, hmac, 4))).toBe('replay');
    // a kept one still works and matches the sender
    expect(hex(ratchetReceive(second.chain, 5, hmac, 4).messageKey)).toBe(hex(keys[5]!.key));
    expect(hex(ratchetReceive(second.chain, 3, hmac, 4).messageKey)).toBe(hex(keys[3]!.key));
  });

  it('starts from the position in an skd (a new member cannot read earlier messages)', () => {
    const key = ck0();
    const sender = send(createSendChain(0, key), 3); // messages 0,1,2 already sent
    const joinKey = sender.chain.chainKey; // chain key at index 3, what an skd would carry
    const rc = createReceiveChain(0, 3, joinKey);
    expect(code(() => ratchetReceive(rc, 1, hmac))).toBe('replay');
    const next = send(sender.chain, 1).keys[0]!;
    expect(hex(ratchetReceive(rc, 3, hmac).messageKey)).toBe(hex(next.key));
  });

  it('rejects invalid indexes', () => {
    const rc = createReceiveChain(0, 0, ck0());
    expect(code(() => ratchetReceive(rc, -1, hmac))).toBe('bad_index');
    expect(code(() => ratchetReceive(rc, 1.5, hmac))).toBe('bad_index');
    expect(code(() => createReceiveChain(0, -1, ck0()))).toBe('bad_index');
  });

  it('different epochs (new CK_0) produce unrelated keys', () => {
    const a = ratchetSend(createSendChain(0, ck0()), hmac);
    const b = ratchetSend(createSendChain(1, ck0()), hmac);
    expect(hex(a.messageKey)).not.toBe(hex(b.messageKey));
  });

  it('input state is never mutated by a successful call either', () => {
    const rc = createReceiveChain(0, 0, ck0());
    const keyBefore = hex(rc.chainKey);
    ratchetReceive(rc, 3, hmac);
    expect(rc.nextIndex).toBe(0);
    expect(rc.skipped.size).toBe(0);
    expect(hex(rc.chainKey)).toBe(keyBefore);
  });
});
