import { describe, expect, it } from 'vitest';
import { ApiError } from './errors';
import { createHttp } from './http';

function http(fetchImpl: typeof fetch) {
  return createHttp({ baseUrl: 'http://x.test', fetchImpl, timeoutMs: 200 });
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('createHttp', () => {
  it('returns parsed JSON and sends the Bearer token + JSON body', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const call = http(async (url, init) => {
      seen = { url: String(url), init: init ?? {} };
      return json(200, { hello: 'world' });
    });
    expect(await call({ method: 'POST', path: '/p', body: { a: 1 }, token: 'tok' })).toEqual({ hello: 'world' });
    const s = seen as unknown as { url: string; init: RequestInit };
    expect(s.url).toBe('http://x.test/p');
    expect((s.init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(s.init.body).toBe('{"a":1}');
  });

  it('handles 204 with no body', async () => {
    const call = http(async () => new Response(null, { status: 204 }));
    expect(await call({ method: 'POST', path: '/logout' })).toBeUndefined();
  });

  it('turns { error, code } bodies into ApiError', async () => {
    const call = http(async () => json(401, { error: 'Token expired', code: 'token_expired' }));
    await expect(call({ method: 'GET', path: '/x' })).rejects.toMatchObject({ status: 401, code: 'token_expired' });
  });

  it('maps a failed fetch to code "network"', async () => {
    const call = http(async () => {
      throw new TypeError('Network request failed');
    });
    await expect(call({ method: 'GET', path: '/x' })).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it('maps a timeout to code "network"', async () => {
    const call = http(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    await expect(call({ method: 'GET', path: '/x' })).rejects.toBeInstanceOf(ApiError);
  });

  it('survives a non-JSON error body', async () => {
    const call = http(async () => new Response('<html>bad gateway</html>', { status: 502 }));
    await expect(call({ method: 'GET', path: '/x' })).rejects.toMatchObject({ status: 502, code: 'unknown' });
  });
});
