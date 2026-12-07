import { LIMITS } from '@pookie/shared';

/**
 * Sender-key chain ratchet (docs/PROTOCOL.md section 19). Pure logic: the HMAC is injected so the exact
 * same code runs on the phone (libsodium) and in unit tests (node:crypto).
 *
 *   MK_i     = HMAC-SHA256(CK_i, 0x01)    message key, used once
 *   CK_{i+1} = HMAC-SHA256(CK_i, 0x02)    next chain key
 *
 * State objects are never mutated. A function that throws leaves the caller's state untouched, and the
 * caller commits the returned state ONLY after the message verified and decrypted.
 */
export type Hmac = (key: Uint8Array, data: Uint8Array) => Uint8Array;

const MK_LABEL = Uint8Array.of(0x01);
const CK_LABEL = Uint8Array.of(0x02);
const KEY_BYTES = 32;

export type SenderKeyErrorCode = 'bad_key' | 'replay' | 'too_far' | 'bad_index';

export class SenderKeyError extends Error {
  readonly code: SenderKeyErrorCode;

  constructor(code: SenderKeyErrorCode, message: string) {
    super(message);
    this.name = 'SenderKeyError';
    this.code = code;
  }
}

function assertKey(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) throw new SenderKeyError('bad_key', 'chain key must be 32 bytes');
}

function step(chainKey: Uint8Array, hmac: Hmac): { messageKey: Uint8Array; nextChainKey: Uint8Array } {
  return { messageKey: hmac(chainKey, MK_LABEL), nextChainKey: hmac(chainKey, CK_LABEL) };
}

// ---------------- sending ----------------

export interface SendChain {
  epoch: number;
  /** index of the NEXT message this chain will encrypt */
  index: number;
  chainKey: Uint8Array;
}

export function createSendChain(epoch: number, chainKey: Uint8Array): SendChain {
  assertKey(chainKey);
  return { epoch, index: 0, chainKey: chainKey.slice() };
}

/** Message key for the next outgoing message. Commit `chain` only after the message was handed to the server queue. */
export function ratchetSend(
  chain: SendChain,
  hmac: Hmac,
): { chain: SendChain; index: number; messageKey: Uint8Array } {
  const { messageKey, nextChainKey } = step(chain.chainKey, hmac);
  return {
    chain: { epoch: chain.epoch, index: chain.index + 1, chainKey: nextChainKey },
    index: chain.index,
    messageKey,
  };
}

// ---------------- receiving ----------------

export interface ReceiveChain {
  epoch: number;
  /** the next index the chain can derive (everything below was derived already) */
  nextIndex: number;
  chainKey: Uint8Array;
  /** message keys of indexes that were skipped, waiting for their (late) message */
  skipped: ReadonlyMap<number, Uint8Array>;
}

/** Start a receive chain from an `skd` (its `chainIndex` is the position the sender had when it sent it). */
export function createReceiveChain(epoch: number, chainIndex: number, chainKey: Uint8Array): ReceiveChain {
  assertKey(chainKey);
  if (!Number.isInteger(chainIndex) || chainIndex < 0) throw new SenderKeyError('bad_index', 'invalid chain index');
  return { epoch, nextIndex: chainIndex, chainKey: chainKey.slice(), skipped: new Map() };
}

/**
 * Message key for message `index`.
 *  - index == nextIndex: the normal case;
 *  - index  > nextIndex: keys in between are stored (up to `maxSkip`, oldest evicted) for late messages;
 *  - index  < nextIndex: only possible once, from the stored key; otherwise it is a replay.
 * Throws SenderKeyError('replay' | 'too_far' | 'bad_index'); the input chain is never changed.
 */
export function ratchetReceive(
  chain: ReceiveChain,
  index: number,
  hmac: Hmac,
  maxSkip: number = LIMITS.maxSkippedKeys,
): { chain: ReceiveChain; messageKey: Uint8Array } {
  if (!Number.isInteger(index) || index < 0) throw new SenderKeyError('bad_index', 'invalid message index');

  if (index < chain.nextIndex) {
    const key = chain.skipped.get(index);
    if (!key) throw new SenderKeyError('replay', 'message key already used or unknown');
    const skipped = new Map(chain.skipped);
    skipped.delete(index);
    return { chain: { ...chain, skipped }, messageKey: key };
  }

  if (index - chain.nextIndex > maxSkip) throw new SenderKeyError('too_far', 'too many messages skipped');

  const skipped = new Map(chain.skipped);
  let chainKey = chain.chainKey;
  for (let i = chain.nextIndex; i < index; i++) {
    const s = step(chainKey, hmac);
    skipped.set(i, s.messageKey);
    chainKey = s.nextChainKey;
  }
  const last = step(chainKey, hmac);

  // Keep the window bounded: drop the oldest skipped keys.
  while (skipped.size > maxSkip) {
    const oldest = Math.min(...skipped.keys());
    skipped.delete(oldest);
  }

  return {
    chain: { epoch: chain.epoch, nextIndex: index + 1, chainKey: last.nextChainKey, skipped },
    messageKey: last.messageKey,
  };
}
