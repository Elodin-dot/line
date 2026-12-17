// Run with: npm test
// Push support: token registration, waking a phone that is not connected,
// stopping the ring, and keeping a call alive while the phone reconnects.
// Firebase itself is replaced by a fake sender.
process.env.LIVEKIT_API_KEY = 'testkey';
process.env.LIVEKIT_API_SECRET = 'testsecret-testsecret-testsecret-1234';
process.env.LIVEKIT_URL = 'wss://example.livekit.cloud';
process.env.APP_PASSCODE = 'pw';
process.env.CONTACTS = 'Alice,Bob,Cara';
process.env.RING_TIMEOUT_MS = '900';
delete process.env.FIREBASE_SERVICE_ACCOUNT;

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connectClient } = require('socket.io-client');
const { server, io, push } = require('../server');
const {
  initFromEnv,
  createMemoryStore,
  createFirestoreStore,
  createResilientStore,
  parseServiceAccount,
} = require('../push');

let base;
const open = [];
const sent = []; // what the fake Firebase was asked to send
let invalidNext = [];

const TOKEN_BOB = 'bob-token-aaaaaaaaaaaaaaaaaaaaaaaa';
const TOKEN_BOB2 = 'bob-token-bbbbbbbbbbbbbbbbbbbbbbbb';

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

async function until(fn, label, ms = 1500) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for: ' + label);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function login(identity) {
  const socket = connectClient(base, { auth: { identity, passcode: 'pw' }, reconnection: false });
  open.push(socket);
  await waitFor(socket, 'connect');
  return socket;
}

function post(path, body, passcode = 'pw') {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-passcode': passcode },
    body: JSON.stringify(body),
  });
}

const pushesTo = (token) => sent.filter((s) => s.tokens.includes(token));

test('push is off until Firebase is configured', async () => {
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.push, false);
  // Turn push on with a fake sender for the rest of the tests.
  push.sender = async (tokens, data, opts) => {
    sent.push({ tokens, data, opts });
    return { invalid: invalidNext.splice(0) };
  };
  assert.equal((await (await fetch(`${base}/api/health`)).json()).push, true);
});

test('registering a token checks passcode, name and token', async () => {
  assert.equal((await post('/api/push/register', { identity: 'Bob', token: TOKEN_BOB }, 'bad')).status, 401);
  assert.equal((await post('/api/push/register', { identity: 'Mallory', token: TOKEN_BOB })).status, 400);
  assert.equal((await post('/api/push/register', { identity: 'Bob', token: 'short' })).status, 400);
  assert.equal(push.has('Bob'), false);

  const cara = await login('Cara');
  try {
    // Presence also arrives for Cara's own sign-in, so wait for the one that lists Bob.
    const seen = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no presence with reachable Bob')), 3000);
      cara.on('presence', (p) => {
        if (p.reachable && p.reachable.includes('Bob')) {
          clearTimeout(t);
          resolve(p);
        }
      });
    });
    const ok = await post('/api/push/register', { identity: 'bob', token: TOKEN_BOB });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, push: true });
    assert.deepEqual((await seen).reachable, ['Bob']);
    assert.equal(push.has('Bob'), true);
  } finally {
    cara.disconnect();
  }
});

test('a phone that is not connected is rung by push, and answers after it wakes', async () => {
  sent.length = 0;
  const alice = await login('Alice');
  const ringing = waitFor(alice, 'call:ringing');
  alice.emit('call:invite', { to: 'Bob' });
  const { id } = await ringing;

  await until(() => pushesTo(TOKEN_BOB).length === 1, 'incoming push');
  const msg = pushesTo(TOKEN_BOB)[0];
  assert.deepEqual(msg.data, { type: 'incoming', callId: id, caller: 'Alice', ringMs: '900' });
  assert.equal(msg.opts.ttlMs, 900);
  assert.ok(!('from' in msg.data), '"from" is reserved by Firebase');

  // The phone wakes up and signs in: the pending call is sent to it.
  const bobIncoming = new Promise((resolve) => {
    const s = connectClient(base, { auth: { identity: 'Bob', passcode: 'pw' }, reconnection: false });
    open.push(s);
    s.once('call:incoming', (d) => resolve({ s, d }));
  });
  const { s: bob, d } = await bobIncoming;
  assert.deepEqual(d, { id, from: 'Alice' });

  const accepted = waitFor(alice, 'call:accepted');
  bob.emit('call:accept', { id });
  await accepted;
  // Accepting stops the ringing on all of Bob's phones.
  await until(() => pushesTo(TOKEN_BOB).some((p) => p.data.type === 'cancel'), 'cancel push');
  assert.deepEqual(pushesTo(TOKEN_BOB).at(-1).data, { type: 'cancel', callId: id });

  const res = await fetch(`${base}/api/token?callId=${id}&identity=Bob`, { headers: { 'x-passcode': 'pw' } });
  assert.equal(res.status, 200);
  alice.emit('call:end', { id });
  await waitFor(bob, 'call:ended');
  alice.disconnect();
  bob.disconnect();
});

test('someone with no registered phone and no connection is still offline', async () => {
  const alice = await login('Alice');
  const un = waitFor(alice, 'call:unavailable');
  alice.emit('call:invite', { to: 'Cara' });
  assert.deepEqual(await un, { to: 'Cara', reason: 'offline' });
  alice.disconnect();
});

test('caller cancels: the callee phone is told to stop ringing', async () => {
  sent.length = 0;
  const alice = await login('Alice');
  const { id } = await (async () => {
    const r = waitFor(alice, 'call:ringing');
    alice.emit('call:invite', { to: 'Bob' });
    return r;
  })();
  await until(() => pushesTo(TOKEN_BOB).length === 1, 'incoming push');
  alice.emit('call:cancel', { id });
  await until(() => pushesTo(TOKEN_BOB).length === 2, 'cancel push');
  assert.deepEqual(pushesTo(TOKEN_BOB)[1].data, { type: 'cancel', callId: id });
  alice.disconnect();
});

test('nobody answers: caller is told, and the ring is stopped by push', async () => {
  sent.length = 0;
  const alice = await login('Alice');
  const ringing = waitFor(alice, 'call:ringing');
  alice.emit('call:invite', { to: 'Bob' });
  const { id } = await ringing;
  const missed = await waitFor(alice, 'call:missed', 2500);
  assert.deepEqual(missed, { id, role: 'caller', peer: 'Bob' });
  await until(() => pushesTo(TOKEN_BOB).some((p) => p.data.type === 'cancel'), 'cancel push');
  alice.disconnect();
});

test('a callee whose app drops its connection keeps ringing, and gets the call again', async () => {
  const alice = await login('Alice');
  const bob1 = await login('Bob');
  const ringing = waitFor(alice, 'call:ringing');
  const first = waitFor(bob1, 'call:incoming');
  alice.emit('call:invite', { to: 'Bob' });
  const { id } = await ringing;
  await first;

  let declined = false;
  alice.on('call:declined', () => { declined = true; });
  bob1.disconnect();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(declined, false, 'call must not be declined when the phone can be woken');

  const again = await new Promise((resolve) => {
    const s = connectClient(base, { auth: { identity: 'Bob', passcode: 'pw' }, reconnection: false });
    open.push(s);
    s.once('call:incoming', (d) => resolve({ s, d }));
  });
  assert.deepEqual(again.d, { id, from: 'Alice' });
  alice.emit('call:cancel', { id });
  await waitFor(again.s, 'call:cancelled');
  alice.disconnect();
  again.s.disconnect();
});

test('a stale connection replaced by the phone waking up does not end the ring', async () => {
  const alice = await login('Alice');
  const stale = await login('Bob'); // looks connected, but the phone was asleep
  const ringing = waitFor(alice, 'call:ringing');
  alice.emit('call:invite', { to: 'Bob' });
  const { id } = await ringing;

  let declined = false;
  alice.on('call:declined', () => { declined = true; });
  const fresh = await new Promise((resolve) => {
    const s = connectClient(base, { auth: { identity: 'Bob', passcode: 'pw' }, reconnection: false });
    open.push(s);
    s.once('call:incoming', (d) => resolve({ s, d }));
  });
  assert.equal(fresh.d.id, id);
  assert.equal(declined, false);
  assert.equal(stale.connected, false);
  alice.emit('call:cancel', { id });
  alice.disconnect();
  fresh.s.disconnect();
});

test('without a registered phone, a disconnect still declines (old behaviour)', async () => {
  const alice = await login('Alice');
  const cara = await login('Cara');
  const ringing = waitFor(alice, 'call:ringing');
  alice.emit('call:invite', { to: 'Cara' });
  await ringing;
  const declined = waitFor(alice, 'call:declined');
  cara.disconnect();
  await declined;
  alice.disconnect();
});

test('two phones: one answers, the other is told to stop; dead tokens are dropped', async () => {
  sent.length = 0;
  await post('/api/push/register', { identity: 'Bob', token: TOKEN_BOB2 });
  const alice = await login('Alice');
  const ringing = waitFor(alice, 'call:ringing');
  invalidNext = [TOKEN_BOB2]; // Firebase says the second phone no longer exists
  alice.emit('call:invite', { to: 'Bob' });
  const { id } = await ringing;
  await until(() => sent.length >= 1, 'incoming push');
  assert.deepEqual(sent[0].tokens.sort(), [TOKEN_BOB, TOKEN_BOB2].sort());
  await until(() => !push.has('Bob') || sent[0] !== undefined, 'tokens');
  alice.emit('call:cancel', { id });
  await until(() => sent.length >= 2, 'cancel push');
  assert.deepEqual(sent[1].tokens, [TOKEN_BOB], 'the dead token is gone');
  alice.disconnect();
});

test('signing out removes the phone', async () => {
  const res = await post('/api/push/unregister', { identity: 'Bob', token: TOKEN_BOB });
  assert.equal(res.status, 200);
  assert.equal(push.has('Bob'), false);
});

test('cancel pressed just as the callee answers ends the call for both', async () => {
  const alice = await login('Alice');
  const cara = await login('Cara');
  const ringing = waitFor(alice, 'call:ringing');
  alice.emit('call:invite', { to: 'Cara' });
  const { id } = await ringing;
  await waitFor(cara, 'call:incoming');
  cara.emit('call:accept', { id });
  alice.emit('call:cancel', { id }); // arrives after the accept
  assert.deepEqual((await waitFor(cara, 'call:ended')).reason, 'hangup');
  alice.disconnect();
  cara.disconnect();
});

/* ---------- storage ---------- */
function fakeFirestore() {
  const docs = new Map();
  const FieldValue = {
    arrayUnion: (t) => ({ op: 'union', t }),
    arrayRemove: (t) => ({ op: 'remove', t }),
  };
  const db = {
    collection: () => ({
      doc: (id) => ({
        async set(obj, opts) {
          const cur = docs.get(id) || {};
          const next = { ...(opts && opts.merge ? cur : {}), ...obj };
          if (obj.tokens && obj.tokens.op) {
            const list = new Set(cur.tokens || []);
            if (obj.tokens.op === 'union') list.add(obj.tokens.t);
            else list.delete(obj.tokens.t);
            next.tokens = [...list];
          }
          docs.set(id, next);
        },
      }),
      async get() {
        return { docs: [...docs.entries()].map(([id, d]) => ({ id, data: () => d })) };
      },
    }),
  };
  return { db, FieldValue };
}

test('Firestore store keeps tokens per person', async () => {
  const { db, FieldValue } = fakeFirestore();
  const store = createFirestoreStore(db, FieldValue);
  await store.add('Bob', 'one');
  await store.add('Bob', 'two');
  await store.add('Bob', 'one');
  await store.remove('Bob', 'two');
  assert.deepEqual(await store.loadAll(), [{ name: 'Bob', tokens: ['one'] }]);
});

test('tokens survive a restart (new manager, same store)', async () => {
  const store = createMemoryStore();
  const { createPush } = require('../push');
  const first = createPush({ sender: async () => ({}), store });
  await first.register('Bob', TOKEN_BOB);
  const second = createPush({ sender: async () => ({}), store });
  assert.equal(second.has('Bob'), false);
  await second.load();
  assert.equal(second.has('Bob'), true);
});

test('if Firestore is not available, it falls back to memory without failing', async () => {
  const warnings = [];
  const broken = {
    kind: 'firestore',
    loadAll: async () => { throw new Error('NOT_FOUND'); },
    add: async () => { throw new Error('NOT_FOUND'); },
    remove: async () => { throw new Error('NOT_FOUND'); },
  };
  const store = createResilientStore(broken, createMemoryStore(), { warn: (m) => warnings.push(m) });
  await store.add('Bob', 'x');
  assert.deepEqual(await store.loadAll(), [{ name: 'Bob', tokens: ['x'] }]);
  assert.equal(store.kind, 'memory');
  assert.equal(warnings.length, 1);
});

test('the service account can be pasted as JSON or as base64', () => {
  const sa = { type: 'service_account', project_id: 'line', private_key: 'k', client_email: 'e' };
  assert.deepEqual(parseServiceAccount(JSON.stringify(sa)), sa);
  assert.deepEqual(parseServiceAccount(Buffer.from(JSON.stringify(sa)).toString('base64')), sa);
  assert.throws(() => parseServiceAccount('not json'));
});

test('startup with a real-shaped service account turns push on (no network needed)', () => {
  const { generateKeyPairSync } = require('node:crypto');
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const sa = {
    type: 'service_account',
    project_id: 'line-test',
    private_key_id: 'abc',
    private_key: privateKey,
    client_email: 'firebase-adminsdk-x@line-test.iam.gserviceaccount.com',
    client_id: '1',
    token_uri: 'https://oauth2.googleapis.com/token',
  };
  // Garbage must not crash the server: push just stays off. (Run first: a started app is reused.)
  const bad = initFromEnv({ FIREBASE_SERVICE_ACCOUNT: '{"nope":1}' }, { warn: () => {} });
  assert.equal(bad.enabled, false);

  const warnings = [];
  const p = initFromEnv({ FIREBASE_SERVICE_ACCOUNT: JSON.stringify(sa) }, { warn: (m) => warnings.push(m) });
  assert.deepEqual(warnings, []);
  assert.equal(p.enabled, true);
  assert.equal(p.store.kind, 'firestore');
});

test('push logs what happened to each send, without tokens', async () => {
  const { createPush } = require('../push');
  const lines = [];
  const log = { warn: (m) => lines.push(m), log: (m) => lines.push(m) };
  const sender = async () => ({ invalid: [], sent: 0, failures: ['messaging/third-party-auth-error'] });
  const push = createPush({ sender, log });
  await push.register('Dan', 'secret-token-value-1234567890');
  await push.notify('Dan', { type: 'incoming', callId: 'c1' });
  const text = lines.join('\n');
  assert.match(text, /phone registered for Dan \(1 phone\)/);
  assert.match(text, /incoming to Dan: 0 sent, 1 failed \(messaging\/third-party-auth-error\)/);
  assert.ok(!text.includes('secret-token-value'), 'tokens must never be logged');
});

test('the push test endpoint checks the passcode and that a phone is registered', async () => {
  const post = (body, pass) =>
    fetch(`${base}/api/push/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(pass ? { 'x-passcode': pass } : {}) },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ identity: 'Daniel' }, 'wrong')).status, 401);
  assert.equal((await post({ identity: 'Nobody' }, 'pw')).status, 400);
  const unregistered = ['Alice', 'Bob', 'Cara'].find((n) => !push.has(n));
  assert.ok(unregistered, 'at least one test person has no phone registered');
  assert.equal((await post({ identity: unregistered }, 'pw')).status, 409);
});
