// Run with: npm test
// Starts the real server on a random port and checks accounts, contacts, ringing, accept,
// decline, cancel, busy, timeout, disconnect, history and token rules.
process.env.LIVEKIT_API_KEY = 'testkey';
process.env.LIVEKIT_API_SECRET = 'testsecret-testsecret-testsecret-1234';
process.env.LIVEKIT_URL = 'wss://example.livekit.cloud';
process.env.APP_PASSCODE = 'pw';
process.env.RING_TIMEOUT_MS = '500';
process.env.SIGNUPS_PER_HOUR = '1000';
delete process.env.FIREBASE_SERVICE_ACCOUNT;

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const { waitFor, login, api } = h;

test.before(async () => {
  await h.start();
  await h.makeFriends(['Alice', 'Bob', 'Cara']);
});
test.after(() => h.stop());

const token = (callId, as) => api('GET', `/api/token?callId=${callId}`, null, as);

// Starts a call from `a` to `bName` and returns the call id once it is ringing.
async function ring(a, b, bName) {
  const incoming = waitFor(b, 'call:incoming');
  const ringing = waitFor(a, 'call:ringing');
  a.emit('call:invite', { to: bName });
  const [inc, rng] = await Promise.all([incoming, ringing]);
  assert.equal(inc.id, rng.id);
  return inc.id;
}

test('sign-up checks the invite code, username and password', async () => {
  const post = (body) => api('POST', '/api/signup', body);
  assert.equal((await post({ username: 'Zed', password: h.PASSWORD, invite: 'nope' })).status, 401);
  assert.equal((await post({ username: 'ab', password: h.PASSWORD, invite: 'pw' })).status, 400);
  assert.equal((await post({ username: 'bad name', password: h.PASSWORD, invite: 'pw' })).status, 400);
  assert.equal((await post({ username: 'Zed', password: 'short', invite: 'pw' })).status, 400);
  assert.equal((await post({ username: 'alice', password: h.PASSWORD, invite: 'pw' })).status, 409);
  const ok = await post({ username: 'Zed', password: h.PASSWORD, invite: 'pw' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).username, 'Zed');
});

test('login accepts the right password in any letter case of the name, and nothing else', async () => {
  const good = await api('POST', '/api/login', { username: 'ALICE', password: h.PASSWORD });
  assert.equal(good.status, 200);
  const body = await good.json();
  assert.equal(body.username, 'Alice'); // the name as it was created
  assert.equal((await api('POST', '/api/login', { username: 'Alice', password: 'wrong-password' })).status, 401);
  assert.equal((await api('POST', '/api/login', { username: 'Nobody', password: h.PASSWORD })).status, 401);
});

test('config says whether an invite code is needed', async () => {
  assert.deepEqual(await (await api('GET', '/api/config')).json(), { inviteRequired: true });
});

test('the API and the socket reject missing, forged and expired tokens', async () => {
  assert.equal((await api('GET', '/api/me')).status, 401);
  assert.equal((await api('GET', '/api/me', null, 'Alice')).status, 200);
  const fake = h.tokens.sign('Alice').slice(0, -3) + 'abc';
  assert.equal(await h.rejected(fake), 'please sign in');
  assert.equal(await h.rejected(undefined), 'please sign in');
  assert.equal(await h.rejected(h.tokens.sign('Ghost')), 'please sign in'); // signed, but no such account
  assert.equal(h.tokens.verify(h.tokens.sign('Alice', Date.now() - 40 * 24 * 3600 * 1000)), null);
});

test('contacts: search, add, remove', async () => {
  await h.signup('Moses');
  const found = await (await api('GET', '/api/users/search?q=mo', null, 'Alice')).json();
  assert.deepEqual(found.users, [{ username: 'Moses', added: false }]);
  assert.deepEqual((await (await api('GET', '/api/users/search?q=a', null, 'Alice')).json()).users, []);

  const added = await (await api('POST', '/api/contacts', { username: 'moses' }, 'Alice')).json();
  assert.ok(added.contacts.includes('Moses'));
  assert.deepEqual((await (await api('GET', '/api/users/search?q=mos', null, 'Alice')).json()).users, [
    { username: 'Moses', added: true },
  ]);
  assert.equal((await api('POST', '/api/contacts', { username: 'Alice' }, 'Alice')).status, 404);
  assert.equal((await api('POST', '/api/contacts', { username: 'Nobody' }, 'Alice')).status, 404);

  const removed = await (await api('DELETE', '/api/contacts/Moses', null, 'Alice')).json();
  assert.ok(!removed.contacts.includes('Moses'));
  const me = await (await api('GET', '/api/me', null, 'Alice')).json();
  assert.ok(!me.contacts.includes('Moses') && me.contacts.includes('Bob'));
});

test('you can call back someone who rang you, even if you never added them', async () => {
  await h.signup('Dana');
  await h.signup('Eli');
  await h.signup('Fay');
  await api('POST', '/api/contacts', { username: 'Eli' }, 'Dana'); // one way: Eli never added Dana
  const dana = await login('Dana');
  const eli = await login('Eli');

  // Before any call, Eli cannot ring Dana.
  const before = waitFor(eli, 'call:unavailable');
  eli.emit('call:invite', { to: 'Dana' });
  assert.equal((await before).reason, 'invalid');

  // Dana rings Eli and gives up: a missed call for Eli.
  const id = await ring(dana, eli, 'Eli');
  const cancelled = waitFor(eli, 'call:cancelled');
  dana.emit('call:cancel', { id });
  await cancelled;
  for (let i = 0; i < 100; i++) {
    const calls = (await (await api('GET', '/api/history', null, 'Eli')).json()).calls;
    if (calls.length) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  // Now Eli can call Dana back.
  const back = await ring(eli, dana, 'Dana');
  const stop = waitFor(dana, 'call:cancelled');
  eli.emit('call:cancel', { id: back });
  await stop;

  // But someone who never rang Eli is still refused.
  const nope = waitFor(eli, 'call:unavailable');
  eli.emit('call:invite', { to: 'Fay' });
  assert.equal((await nope).reason, 'invalid');
  dana.disconnect();
  eli.disconnect();
});

test('you can only call people you have added', async () => {
  const a = await login('Alice');
  const reply = waitFor(a, 'call:unavailable');
  a.emit('call:invite', { to: 'Moses' }); // exists, but not a contact of Alice
  assert.deepEqual(await reply, { to: 'Moses', reason: 'invalid' });
  const ghost = waitFor(a, 'call:unavailable');
  a.emit('call:invite', { to: 'Nobody' });
  assert.equal((await ghost).reason, 'invalid');
  a.disconnect();
});

test('presence shows who is online', async () => {
  const a = await login('Alice');
  const seen = new Promise((resolve) => {
    a.on('presence', (p) => p.online.includes('Bob') && resolve(p.online));
  });
  const b = await login('Bob');
  const list = await seen;
  assert.ok(list.includes('Bob') && !list.includes('Alice'), 'only contacts are listed, not yourself');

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
  assert.equal((await token(id, null)).status, 401);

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

test('history records answered, declined, missed and cancelled calls for both people', async () => {
  await h.signup('Hist1');
  await h.signup('Hist2');
  await api('POST', '/api/contacts', { username: 'Hist2' }, 'Hist1');
  const a = await login('Hist1');
  const b = await login('Hist2');

  // answered, for about a second
  let id = await ring(a, b, 'Hist2');
  const acc = waitFor(a, 'call:accepted');
  b.emit('call:accept', { id });
  await acc;
  await new Promise((r) => setTimeout(r, 1100));
  const ended = waitFor(b, 'call:ended');
  a.emit('call:end', { id });
  await ended;

  // declined
  id = await ring(a, b, 'Hist2');
  const dec = waitFor(a, 'call:declined');
  b.emit('call:decline', { id });
  await dec;

  // cancelled by the caller
  id = await ring(a, b, 'Hist2');
  const can = waitFor(b, 'call:cancelled');
  a.emit('call:cancel', { id });
  await can;

  // missed: nobody answers
  const missed = waitFor(b, 'call:missed', 2000);
  await ring(a, b, 'Hist2');
  await missed;

  await new Promise((r) => setTimeout(r, 100));
  const mine = (await (await api('GET', '/api/history', null, 'Hist1')).json()).calls;
  const theirs = (await (await api('GET', '/api/history', null, 'Hist2')).json()).calls;
  assert.deepEqual(mine.map((c) => c.outcome).sort(), ['answered', 'cancelled', 'declined', 'missed']);
  assert.ok(mine.every((c) => c.direction === 'out' && c.peer === 'Hist2'));
  assert.ok(theirs.every((c) => c.direction === 'in' && c.peer === 'Hist1'));
  assert.equal(theirs.length, 4);
  assert.ok(mine.find((c) => c.outcome === 'answered').duration >= 1);
  assert.ok(mine[0].at >= mine[3].at, 'newest first');
  [a, b].forEach((s) => s.disconnect());
});

test('someone who answers your call becomes a contact, so they can call back', async () => {
  await h.signup('Newbie');
  await h.signup('Oldie');
  await api('POST', '/api/contacts', { username: 'Newbie' }, 'Oldie'); // only Oldie added Newbie
  const oldie = await login('Oldie');
  const newbie = await login('Newbie');
  const id = await ring(oldie, newbie, 'Newbie');
  const acc = waitFor(newbie, 'call:accepted');
  newbie.emit('call:accept', { id });
  await acc;
  const me = await (await api('GET', '/api/me', null, 'Newbie')).json();
  assert.ok(me.contacts.includes('Oldie'));
  oldie.emit('call:end', { id });
  [oldie, newbie].forEach((s) => s.disconnect());
});

test('presence only lists your own contacts', async () => {
  await h.signup('Loner');
  const loner = await login('Loner');
  const next = waitFor(loner, 'presence');
  const bob = await login('Bob'); // makes the server send everyone a fresh presence list
  const seen = await next;
  assert.deepEqual(seen.online, []);
  assert.deepEqual(seen.reachable, []);
  [loner, bob].forEach((s) => s.disconnect());
});
