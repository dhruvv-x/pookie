// Test helper for Phase 2b: acts as a SECOND device of your account (from the PC), so you can check that
// "log out one device" / "log out all" end the phone's session immediately.
// Usage (server must be running):   pnpm second-device            (default http://localhost:5001)
//                                   pnpm second-device http://localhost:5001
import { randomUUID } from 'node:crypto';
import readline from 'node:readline/promises';
import sodiumModule from 'libsodium-wrappers';

const base = process.argv[2] ?? 'http://localhost:5001';
const sodium = sodiumModule.default ?? sodiumModule;
await sodium.ready;

const b64 = (u) => Buffer.from(u).toString('base64');
const identity = sodium.crypto_box_keypair();
const signing = sodium.crypto_sign_keypair();
const device = {
  deviceId: randomUUID(),
  name: 'PC test device',
  platform: 'android',
  identityKey: b64(identity.publicKey),
  signingKey: b64(signing.publicKey),
  identityKeySignature: b64(sodium.crypto_sign_detached(identity.publicKey, signing.privateKey)),
};

async function call(method, path, { body, token } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${json?.code ?? ''} ${json?.error ?? ''}`);
  return json;
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const email = (await rl.question('Email of your test account: ')).trim();
const password = await rl.question('Password (shown on screen, use a test account): ');

const auth = await call('POST', '/api/auth/login', { body: { email, password, device } });
let token = auth.tokens.accessToken;
console.log(`\nLogged in as a new device "PC test device".`);

for (;;) {
  const { devices } = await call('GET', '/api/devices', { token });
  console.log('\nYour devices:');
  devices.forEach((d, i) => console.log(`  ${i + 1}. ${d.name} (${d.platform})${d.current ? '  <- this PC script' : ''}`));
  console.log('\nWhat now?');
  console.log('  <number>  log out that device (e.g. your phone)');
  console.log('  all       log out ALL devices (this script too)');
  console.log('  q         quit');
  const answer = (await rl.question('> ')).trim().toLowerCase();
  if (answer === 'q') break;
  if (answer === 'all') {
    await call('POST', '/api/auth/logout-all', { token });
    console.log('Logged out everywhere.');
    break;
  }
  const picked = devices[Number(answer) - 1];
  if (!picked) { console.log('Not a valid choice.'); continue; }
  if (picked.current) { console.log('Pick a device other than this script.'); continue; }
  await call('DELETE', `/api/devices/${picked.id}`, { token });
  console.log(`Logged out "${picked.name}". On the phone, pull down to refresh in Settings: it must go to the login screen.`);
}

try { await call('POST', '/api/auth/logout', { token }); } catch { /* already logged out */ }
rl.close();
