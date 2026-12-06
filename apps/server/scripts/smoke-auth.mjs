// Live smoke test for Phase 2a. Needs the server running (pnpm dev:server in another terminal).
// Usage: pnpm smoke:auth            (default http://localhost:5001)
//        pnpm smoke:auth http://localhost:5000
import { randomBytes, randomUUID } from 'node:crypto';
import sodiumModule from 'libsodium-wrappers';

const base = process.argv[2] ?? 'http://localhost:5001';
const sodium = sodiumModule.default ?? sodiumModule;
await sodium.ready;

const b64 = (u) => Buffer.from(u).toString('base64');
function makeDevice(name) {
  const identity = sodium.crypto_box_keypair();
  const signing = sodium.crypto_sign_keypair();
  return {
    deviceId: randomUUID(),
    name,
    platform: 'android',
    identityKey: b64(identity.publicKey),
    signingKey: b64(signing.publicKey),
    identityKeySignature: b64(sodium.crypto_sign_detached(identity.publicKey, signing.privateKey)),
  };
}

async function call(method, path, { body, token } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

let failed = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  ${extra}`}`);
  if (!cond) failed += 1;
}

const email = `smoke-${randomBytes(4).toString('hex')}@example.com`;
const password = `Smoke-${randomBytes(6).toString('hex')}`;
console.log(`Server: ${base}\nTest account: ${email}\n`);

const health = await call('GET', '/ready');
check('server is ready (mongo + redis)', health.status === 200, JSON.stringify(health.json));
if (health.status !== 200) process.exit(1);

// register
const dev1 = makeDevice('Smoke phone 1');
const reg = await call('POST', '/api/auth/register', { body: { email, password, displayName: 'Smoke Test', device: dev1 } });
check('register -> 201 with tokens', reg.status === 201 && reg.json?.tokens?.accessToken, JSON.stringify(reg.json));
const t1 = reg.json?.tokens;

check('register with forged device signature -> 400 invalid_device_keys', (await (async () => {
  const bad = makeDevice('bad');
  bad.identityKeySignature = b64(sodium.randombytes_buf(64));
  const r = await call('POST', '/api/auth/register', { body: { email: `x-${email}`, password, displayName: 'Bad', device: bad } });
  return r.status === 400 && r.json?.code === 'invalid_device_keys';
})()));

const me = await call('GET', '/api/auth/me', { token: t1?.accessToken });
check('GET /me with access token -> 200', me.status === 200 && me.json?.user?.email === email, JSON.stringify(me.json));
check('GET /me without token -> 401', (await call('GET', '/api/auth/me')).status === 401);

// lookup
const lk = await call('GET', `/api/users/lookup?email=${encodeURIComponent(email)}`, { token: t1?.accessToken });
check('lookup exact email -> user with 1 device key', lk.status === 200 && lk.json?.devices?.length === 1, JSON.stringify(lk.json));
const part = await call('GET', `/api/users/lookup?email=${encodeURIComponent(email.slice(0, 8))}`, { token: t1?.accessToken });
check('lookup with partial email -> 400 (no prefix search)', part.status === 400);

// wrong password / unknown email give the same answer
const wrong = await call('POST', '/api/auth/login', { body: { email, password: 'definitely-wrong-1', device: makeDevice('w') } });
const unknown = await call('POST', '/api/auth/login', { body: { email: `nobody-${email}`, password: 'definitely-wrong-1', device: makeDevice('u') } });
check('wrong password and unknown email -> identical 401', wrong.status === 401 && unknown.status === 401 && JSON.stringify(wrong.json) === JSON.stringify(unknown.json), `${JSON.stringify(wrong.json)} vs ${JSON.stringify(unknown.json)}`);

// refresh rotation + replay
const r1 = await call('POST', '/api/auth/refresh', { body: { refreshToken: t1?.refreshToken } });
check('refresh -> new tokens', r1.status === 200 && r1.json?.tokens?.refreshToken && r1.json.tokens.refreshToken !== t1?.refreshToken, JSON.stringify(r1.json));
const replay = await call('POST', '/api/auth/refresh', { body: { refreshToken: t1?.refreshToken } });
check('replaying the OLD refresh token -> 401 session_revoked', replay.status === 401 && replay.json?.code === 'session_revoked', JSON.stringify(replay.json));
const afterReplay = await call('GET', '/api/auth/me', { token: r1.json?.tokens?.accessToken });
check('after theft detection the device is dead immediately -> 401', afterReplay.status === 401, JSON.stringify(afterReplay.json));

// two devices, logout one
const login2 = await call('POST', '/api/auth/login', { body: { email, password, device: makeDevice('Smoke phone 2') } });
const login3 = await call('POST', '/api/auth/login', { body: { email, password, device: makeDevice('Smoke phone 3') } });
check('login on two more devices -> 200', login2.status === 200 && login3.status === 200, JSON.stringify([login2.json, login3.json]));
const a2 = login2.json?.tokens?.accessToken;
const a3 = login3.json?.tokens?.accessToken;

const list = await call('GET', '/api/devices', { token: a2 });
check('GET /devices lists active devices and marks the current one', list.status === 200 && list.json?.devices?.some((d) => d.current), JSON.stringify(list.json));

const del = await call('DELETE', `/api/devices/${login3.json?.device?.id}`, { token: a2 });
check('DELETE /devices/:id -> 204', del.status === 204, JSON.stringify(del.json));
const dead = await call('GET', '/api/auth/me', { token: a3 });
check('logged-out device token stops working IMMEDIATELY (still within its 15 minutes)', dead.status === 401, JSON.stringify(dead.json));
const alive = await call('GET', '/api/auth/me', { token: a2 });
check('other device still works', alive.status === 200);

// logout-all
const out = await call('POST', '/api/auth/logout-all', { token: a2 });
check('logout-all -> 204', out.status === 204);
check('after logout-all the token is dead', (await call('GET', '/api/auth/me', { token: a2 })).status === 401);

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
