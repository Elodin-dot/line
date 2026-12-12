// Run with: npm test
// Starts the real server on a random port and checks ringing, accept, decline,
// cancel, busy, timeout, disconnect and token rules.
process.env.LIVEKIT_API_KEY = 'testkey';
process.env.LIVEKIT_API_SECRET = 'testsecret-testsecret-testsecret-1234';
process.env.LIVEKIT_URL = 'wss://example.livekit.cloud';
process.env.APP_PASSCODE = 'pw';
process.env.CONTACTS = 'Alice,Bob,Cara';
process.env.RING_TIMEOUT_MS = '500';

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connectClient } = require('socket.io-client');
const { server, io } = require('../server');

let base;
const open = [];

test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  open.forEach((s) => s.disconnect());
  io.close();
  await new Promise((resolve) => server.close(resolve));
});

function waitFor(socket, event, ms = 1500) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), ms);
    socket.once(event, (data) => {
      clearTimeout(t);
      resolve(data);
    });
  });
}

async function login(identity, passcode = 'pw') {
  const socket = connectClient(base, { auth: { identity, passcode }, reconnection: false });
  open.push(socket);
  await waitFor(socket, 'connect');
  return socket;
}

async function rejected(identity, passcode) {
  const socket = connectClient(base, { auth: { identity, passcode }, reconnection: false });
  open.push(socket);
  const err = await new Promise((resolve) => socket.once('connect_error', resolve));
  socket.disconnect();
  return err.message;
}

function token(callId, identity, passcode = 'pw') {
  return fetch(
    `${base}/api/token?callId=${callId}&identity=${identity}`,
    { headers: { 'x-passcode': passcode } }
  );
}

// Starts a call from `a` to `bName` and returns the call id once it is ringing.
async function ring(a, b, bName) {
  const incoming = waitFor(b, 'call:incoming');
  const ringing = waitFor(a, 'call:ringing');
  a.emit('call:invite', { to: bName });
  const [inc, rng] = await Promise.all([incoming, ringing]);
  assert.equal(inc.id, rng.id);
  return inc.id;
}

test('rejects a wrong passcode and unknown users', async () => {
  assert.equal(await rejected('Alice', 'nope'), 'wrong passcode');
  assert.equal(await rejected('Mallory', 'pw'), 'unknown user');
});

test('config lists people and requires a passcode', async () => {
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.deepEqual(cfg, { passcodeRequired: true, people: ['Alice', 'Bob', 'Cara'] });
});

test('presence shows who is online', async () => {
  const a = await login('Alice');
  const seen = new Promise((resolve) => {
    a.on('presence', (p) => p.online.includes('Bob') && resolve(p.online));
  });
  const b = await login('Bob');
  const list = await seen;
  assert.ok(list.includes('Alice') && list.includes('Bob'));

  const gone = new Promise((resolve) => {
    a.on('presence', (p) => !p.online.includes('Bob') && resolve(p.online));
  });
  b.disconnect();
  assert.ok(!(await gone).includes('Bob'));
  a.disconnect();
});

test('calling someone who is offline is reported', async () => {
  const a = await login('Alice');
  const reply = waitFor(a, 'call:unavailable');
  a.emit('call:invite', { to: 'Bob' });
  assert.deepEqual(await reply, { to: 'Bob', reason: 'offline' });
  a.disconnect();
});

test('ring, accept, tokens, end', async () => {
  const a = await login('Alice');
  const b = await login('Bob');
  const c = await login('Cara');

  const id = await ring(a, b, 'Bob');

  // No token while it is only ringing.
  assert.equal((await token(id, 'Alice')).status, 403);

  const accA = waitFor(a, 'call:accepted');
  const accB = waitFor(b, 'call:accepted');
  b.emit('call:accept', { id });
  assert.deepEqual(await accA, { id, peer: 'Bob' });
  assert.deepEqual(await accB, { id, peer: 'Alice' });

  // Both participants get a token for the same room; outsiders do not.
  const ra = await token(id, 'Alice');
  const rb = await token(id, 'Bob');
  assert.equal(ra.status, 200);
  assert.equal(rb.status, 200);
  const ja = await ra.json();
  const jb = await rb.json();
  assert.equal(ja.room, jb.room);
  assert.equal((await token(id, 'Cara')).status, 403);
  assert.equal((await token(id, 'Alice', 'wrong')).status, 401);

  // A third person calling Bob hears "busy".
  const busy = waitFor(c, 'call:unavailable');
  c.emit('call:invite', { to: 'Bob' });
  assert.deepEqual(await busy, { to: 'Bob', reason: 'busy' });

  const ended = waitFor(a, 'call:ended');
  b.emit('call:end', { id });
  assert.equal((await ended).reason, 'hangup');
  assert.equal((await token(id, 'Alice')).status, 403);

  [a, b, c].forEach((s) => s.disconnect());
});

test('decline tells the caller', async () => {
  const a = await login('Alice');
  const b = await login('Bob');
  const id = await ring(a, b, 'Bob');
  const declined = waitFor(a, 'call:declined');
  b.emit('call:decline', { id });
  assert.equal((await declined).id, id);

  // Both are free again.
  const again = waitFor(b, 'call:incoming');
  a.emit('call:invite', { to: 'Bob' });
  await again;
  [a, b].forEach((s) => s.disconnect());
});

test('cancel tells the callee', async () => {
  const a = await login('Alice');
  const b = await login('Bob');
  const id = await ring(a, b, 'Bob');
  const cancelled = waitFor(b, 'call:cancelled');
  a.emit('call:cancel', { id });
  assert.equal((await cancelled).id, id);
  [a, b].forEach((s) => s.disconnect());
});

test('only the callee can accept', async () => {
  const a = await login('Alice');
  const b = await login('Bob');
  const id = await ring(a, b, 'Bob');
  a.emit('call:accept', { id }); // caller tries to accept their own call
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await token(id, 'Alice')).status, 403);
  [a, b].forEach((s) => s.disconnect());
});

test('unanswered calls time out for both sides', async () => {
  const a = await login('Alice');
  const b = await login('Bob');
  const missedA = waitFor(a, 'call:missed', 2000);
  const missedB = waitFor(b, 'call:missed', 2000);
  await ring(a, b, 'Bob');
  assert.equal((await missedA).role, 'caller');
  assert.equal((await missedB).role, 'callee');
  [a, b].forEach((s) => s.disconnect());
});

test('closing the page during a call ends it for the other person', async () => {
  const a = await login('Alice');
  const b = await login('Bob');
  const id = await ring(a, b, 'Bob');
  const acc = waitFor(a, 'call:accepted');
  b.emit('call:accept', { id });
  await acc;
  const ended = waitFor(a, 'call:ended');
  b.disconnect();
  assert.equal((await ended).reason, 'disconnected');
  a.disconnect();
});

test('a second tab replaces the first', async () => {
  const first = await login('Alice');
  const replaced = waitFor(first, 'session:replaced');
  const second = await login('Alice');
  await replaced;
  assert.ok(second.connected);
  second.disconnect();
});
