// Run with: npm test
// Push support: token registration, waking a phone that is not connected,
// stopping the ring, and keeping a call alive while the phone reconnects.
// Firebase itself is replaced by a fake sender.
process.env.LIVEKIT_API_KEY = 'testkey';
process.env.LIVEKIT_API_SECRET = 'testsecret-testsecret-testsecret-1234';
process.env.LIVEKIT_URL = 'wss://example.livekit.cloud';
process.env.APP_PASSCODE = 'pw';
process.env.RING_TIMEOUT_MS = '900';
process.env.RECONNECT_GRACE_MS = '300';
process.env.SIGNUPS_PER_HOUR = '1000';
delete process.env.FIREBASE_SERVICE_ACCOUNT;

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connectClient } = require('socket.io-client');
const h = require('./helpers');
const { push, waitFor, until, login, api } = h;
const {
  initFromEnv,
  createMemoryStore,
  createFirestoreStore,
  createResilientStore,
  parseServiceAccount,
} = require('../push');

const sent = []; // what the fake Firebase was asked to send
let invalidNext = [];

const TOKEN_BOB = 'bob-token-aaaaaaaaaaaaaaaaaaaaaaaa';
const TOKEN_BOB2 = 'bob-token-bbbbbbbbbbbbbbbbbbbbbbbb';

test.before(async () => {
  await h.start();
  await h.makeFriends(['Alice', 'Bob', 'Cara']);
});
test.after(() => h.stop());

const post = (path, body, as) => api('POST', path, body, as);

// A raw connection (not yet waited on) for someone who has an account.
function connectAs(name) {
  const s = connectClient(h.url(), { auth: { token: h.tokenOf[name] }, reconnection: false });
  h.open.push(s);
  return s;
}

const pushesTo = (token) => sent.filter((s) => s.tokens.includes(token));

test('push is off until Firebase is configured', async () => {
  const health = await (await fetch(`${h.url()}/api/health`)).json();
  assert.equal(health.push, false);
  // Turn push on with a fake sender for the rest of the tests.
  push.sender = async (tokens, data, opts) => {
    sent.push({ tokens, data, opts });
    return { invalid: invalidNext.splice(0) };
  };
  assert.equal((await (await fetch(`${h.url()}/api/health`)).json()).push, true);
});

test('registering a token needs a sign-in and a plausible token', async () => {
  assert.equal((await post('/api/push/register', { token: TOKEN_BOB })).status, 401);
  assert.equal((await post('/api/push/register', { token: 'short' }, 'Bob')).status, 400);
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
    const ok = await post('/api/push/register', { token: TOKEN_BOB }, 'Bob');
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
    const s = connectAs('Bob');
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

  const res = await api('GET', `/api/token?callId=${id}`, null, 'Bob');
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
  await until(() => pushesTo(TOKEN_BOB).some((p) => p.data.type === 'cancel'), 'cancel push');
  const cancel = pushesTo(TOKEN_BOB).find((p) => p.data.type === 'cancel');
  assert.deepEqual(cancel.data, { type: 'cancel', callId: id });
  // Giving up before it is answered also leaves a missed-call note for Bob.
  await until(() => pushesTo(TOKEN_BOB).some((p) => p.data.type === 'missed'), 'missed push');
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

const missedPush = (id) =>
  pushesTo(TOKEN_BOB).find((p) => p.data.type === 'missed' && (!id || p.data.callId === id));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('a missed call leaves a "missed call" push; declined and answered calls do not', async () => {
  const alice = await login('Alice');

  // 1. Nobody answers.
  sent.length = 0;
  let ringing = waitFor(alice, 'call:ringing');
  alice.emit('call:invite', { to: 'Bob' });
  const first = (await ringing).id;
  await waitFor(alice, 'call:missed', 2500);
  await until(() => missedPush(first), 'missed push after a timeout');
  const m = missedPush(first);
  assert.equal(m.data.caller, 'Alice');
  assert.ok(m.opts.ttlMs >= 3600 * 1000, 'it should stay deliverable for a long while');

  // 2. The caller gives up before it is answered.
  sent.length = 0;
  ringing = waitFor(alice, 'call:ringing');
  alice.emit('call:invite', { to: 'Bob' });
  const second = (await ringing).id;
  alice.emit('call:cancel', { id: second });
  await until(() => missedPush(second), 'missed push after the caller cancels');

  // 3. The callee declines: nothing to be told about.
  sent.length = 0;
  const bob = await login('Bob');
  let incoming = waitFor(bob, 'call:incoming');
  alice.emit('call:invite', { to: 'Bob' });
  bob.emit('call:decline', { id: (await incoming).id });
  await pause(250);
  assert.equal(missedPush(), undefined, 'a declined call is not a missed call');

  // 4. The callee answers: not missed either.
  sent.length = 0;
  incoming = waitFor(bob, 'call:incoming');
  alice.emit('call:invite', { to: 'Bob' });
  const answered = (await incoming).id;
  bob.emit('call:accept', { id: answered });
  await waitFor(alice, 'call:accepted');
  alice.emit('call:end', { id: answered });
  await pause(250);
  assert.equal(missedPush(), undefined, 'an answered call is not a missed call');
  alice.disconnect();
  bob.disconnect();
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
    const s = connectAs('Bob');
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
    const s = connectAs('Bob');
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
  await post('/api/push/register', { token: TOKEN_BOB2 }, 'Bob');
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
  const res = await post('/api/push/unregister', { token: TOKEN_BOB }, 'Bob');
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

test('the push test endpoint needs a sign-in and a registered phone', async () => {
  assert.equal((await post('/api/push/test', {})).status, 401);
  assert.equal(push.has('Cara'), false);
  assert.equal((await post('/api/push/test', {}, 'Cara')).status, 409);
});
