// Sends ONE data-only wake-up push to a token and prints Expo's answer (ticket + receipt).
// Usage:  node scripts/push-test.mjs "ExponentPushToken[xxxx]"   (optional: EXPO_ACCESS_TOKEN env)
// Same constant payload the server uses: no text, no sender, no conversation.
const token = process.argv[2];
if (!token || !/^Expo(nent)?PushToken\[.+\]$/.test(token)) {
  console.error('Usage: node scripts/push-test.mjs "ExponentPushToken[...]"');
  process.exit(1);
}
const headers = { 'content-type': 'application/json', accept: 'application/json' };
if (process.env.EXPO_ACCESS_TOKEN) headers.authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;

const msg = { to: token, data: { type: 'sync' }, priority: 'high', ttl: 3600, _contentAvailable: true };
const res = await fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', headers, body: JSON.stringify([msg]) });
const body = await res.json();
console.log('HTTP', res.status, JSON.stringify(body, null, 2));
const ticket = body?.data?.[0];
if (ticket?.status !== 'ok') process.exit(2);

await new Promise((r) => setTimeout(r, 15_000)); // receipts appear after a few seconds
const rr = await fetch('https://exp.host/--/api/v2/push/getReceipts', { method: 'POST', headers, body: JSON.stringify({ ids: [ticket.id] }) });
console.log('RECEIPT', JSON.stringify(await rr.json(), null, 2));
