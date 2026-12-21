// Run with: npm test
// Starts the real server on a random port and checks accounts, contacts, ringing, accept,
// decline, cancel, busy, timeout, disconnect, history and token rules.
process.env.LIVEKIT_API_KEY = 'testkey';
process.env.LIVEKIT_API_SECRET = 'testsecret-testsecret-testsecret-1234';
process.env.LIVEKIT_URL = 'wss://example.livekit.cloud';
process.env.APP_PASSCODE = 'pw';
process.env.RING_TIMEOUT_MS = '500';
process.env.RECONNECT_GRACE_MS = '400';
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

test('changing the password checks the current one and then switches to the new one', async () => {
  await h.signup('Dina');
  const change = (body) => api('POST', '/api/password', body, 'Dina');

  assert.equal((await api('POST', '/api/password', { current: h.PASSWORD, next: 'brand-new-pass' })).status, 401);
  // A wrong current password is 403, never 401, so the app does not sign the person out.
  assert.equal((await change({ current: 'wrong-password', next: 'brand-new-pass' })).status, 403);
  assert.equal((await change({ current: h.PASSWORD, next: 'short' })).status, 400);
  assert.equal((await change({ current: h.PASSWORD, next: h.PASSWORD })).status, 400);
  assert.equal((await change({ next: 'brand-new-pass' })).status, 400);

  assert.equal((await change({ current: h.PASSWORD, next: 'brand-new-pass' })).status, 200);
  assert.equal((await api('POST', '/api/login', { username: 'Dina', password: h.PASSWORD })).status, 401);
  assert.equal((await api('POST', '/api/login', { username: 'Dina', password: 'brand-new-pass' })).status, 200);
  // The session in use keeps working.
  assert.equal((await api('GET', '/api/me', null, 'Dina')).status, 200);
});

test('the install page shows the download link only when it is a plain https link', async () => {
  const get = async () => (await fetch(`${h.url()}/install`)).text();
  delete process.env.APK_URL;
  assert.match(await get(), /download link is not ready/);

  process.env.APK_URL = 'https://expo.dev/accounts/someone/projects/line-app/builds/abc-123';
  const page = await get();
  assert.match(page, /href="https:\/\/expo\.dev\/accounts\/someone\/projects\/line-app\/builds\/abc-123"/);
  assert.match(page, /Download Line for Android/);

  for (const bad of ['javascript:alert(1)', 'http://insecure.example.com/a.apk', 'https://x.example.com/"><script>alert(1)</script>']) {
    process.env.APK_URL = bad;
    const html = await get();
    assert.match(html, /download link is not ready/, bad);
    assert.doesNotMatch(html, /<script>alert/, bad);
  }
  delete process.env.APK_URL;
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
  assert.deepEqual(found.users, [{ username: 'Moses', added: false, blocked: false }]);
  assert.deepEqual((await (await api('GET', '/api/users/search?q=a', null, 'Alice')).json()).users, []);

  const added = await (await api('POST', '/api/contacts', { username: 'moses' }, 'Alice')).json();
  assert.ok(added.contacts.includes('Moses'));
  assert.deepEqual((await (await api('GET', '/api/users/search?q=mos', null, 'Alice')).json()).users, [
    { username: 'Moses', added: true, blocked: false },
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

test('blocking: removes the contact, stops calls both ways, hides presence, and can be undone', async () => {
  await h.makeFriends(['Gus', 'Hana']);
  const gus = await login('Gus');
  let gusSees = [];
  gus.on('presence', (p) => (gusSees = p.online));
  const hana = await login('Hana'); // connecting makes the server announce her to Gus
  await h.until(() => gusSees.includes('Hana'), 'Gus sees Hana online');

  assert.equal((await api('POST', '/api/blocks', { username: 'Nobody' }, 'Hana')).status, 404);
  assert.equal((await api('POST', '/api/blocks', { username: 'Hana' }, 'Hana')).status, 404, 'cannot block yourself');

  const res = await api('POST', '/api/blocks', { username: 'Gus' }, 'Hana');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.blocked, ['Gus']);
  assert.ok(!body.contacts.includes('Gus'), 'blocking removes the contact');
  const me = await (await api('GET', '/api/me', null, 'Hana')).json();
  assert.deepEqual(me.blocked, ['Gus']);
  const search = await (await api('GET', '/api/users/search?q=gus', null, 'Hana')).json();
  assert.equal(search.users[0].blocked, true);

  // Gus no longer sees Hana online.
  await h.until(() => !gusSees.includes('Hana'), 'Gus no longer sees Hana');

  // Gus cannot ring Hana, and is not told why.
  let incoming = false;
  hana.on('call:incoming', () => (incoming = true));
  const refused = waitFor(gus, 'call:unavailable');
  gus.emit('call:invite', { to: 'Hana' });
  assert.equal((await refused).reason, 'offline');
  // Hana cannot ring Gus while he is blocked.
  const mine = waitFor(hana, 'call:unavailable');
  hana.emit('call:invite', { to: 'Gus' });
  assert.equal((await mine).reason, 'blocked');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(incoming, false, 'the blocked caller never rang Hana');

  // Unblocking, and adding him again, puts things back.
  const un = await (await api('DELETE', '/api/blocks/Gus', null, 'Hana')).json();
  assert.deepEqual(un.blocked, []);
  await api('POST', '/api/contacts', { username: 'Gus' }, 'Hana');
  await h.until(() => gusSees.includes('Hana'), 'Gus sees Hana again');
  const back = await ring(gus, hana, 'Hana');
  gus.emit('call:cancel', { id: back });
  gus.disconnect();
  hana.disconnect();
});

test('a dropped connection in a call has time to come back; one that does not ends the call', async () => {
  await h.makeFriends(['Ivan', 'Jade']);
  const ivan = await login('Ivan');
  let jade = await login('Jade');
  const id = await ring(ivan, jade, 'Jade');
  jade.emit('call:accept', { id });
  await waitFor(ivan, 'call:accepted');

  // Jade's connection drops and returns inside the grace period: the call carries on.
  let ended = null;
  ivan.on('call:ended', (e) => (ended = e));
  jade.disconnect();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(ended, null, 'the call is not ended at once');
  jade = await login('Jade');
  const resumed = waitFor(jade, 'call:resumed');
  jade.emit('call:sync', { id });
  assert.deepEqual(await resumed, { id, peer: 'Ivan' });
  await new Promise((r) => setTimeout(r, 600)); // longer than the grace period
  assert.equal(ended, null, 'coming back cancelled the countdown');
  assert.equal((await token(id, 'Jade')).status, 200, 'the call is still live');

  // Asking about a call that is over says so.
  const gone = waitFor(jade, 'call:ended');
  jade.emit('call:sync', { id: 'not-a-call' });
  assert.equal((await gone).reason, 'gone');

  // Now Jade drops and stays away: Ivan is told after the grace period.
  jade.disconnect();
  const e = await waitFor(ivan, 'call:ended', 2000);
  assert.equal(e.reason, 'disconnected');
  ivan.disconnect();
});

test('the app can time its connection with net:ping', async () => {
  const a = await login('Alice');
  const t0 = Date.now();
  await new Promise((resolve) => a.emit('net:ping', resolve));
  assert.ok(Date.now() - t0 < 1000);
  a.disconnect();
});

test('a friend link page opens the app on Android and the browser elsewhere, and never trusts the name', async () => {
  const phone = 'Mozilla/5.0 (Linux; Android 13; CPH2219) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
  const desktop = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
  const get = (path, ua) => fetch(`${h.url()}${path}`, { headers: { 'user-agent': ua } });

  // Android: a link that opens Line, with the install page as the fallback.
  let res = await get('/u/Moses', phone);
  assert.equal(res.status, 200);
  let html = await res.text();
  assert.match(html, /Add Moses on Line/);
  assert.match(html, /href="intent:\/\/add\/Moses#Intent;scheme=projectline;package=ng\.name\.projectline\.line;S\.browser_fallback_url=/);
  assert.match(html, /\/install/);
  assert.match(html, /S\.browser_fallback_url=https?%3A%2F%2F[^;"]*%2Finstall;end/, 'the fallback address is encoded');
  assert.doesNotMatch(html, /S\.browser_fallback_url=https?:\/\//, 'and never written out raw');

  // Anywhere else: continue in the browser, with the name carried along.
  res = await get('/u/Moses', desktop);
  html = await res.text();
  assert.ok(!html.includes('intent://'));
  assert.match(html, /href="\/\?add=Moses"/);

  // It says nothing about whether the account exists: a name nobody has gets the same page.
  res = await get('/u/Nobody_At_All', desktop);
  assert.equal(res.status, 200);

  // Names that are not valid usernames are refused, and nothing is echoed back.
  for (const bad of ['ab', 'a'.repeat(25), 'bad%20name', '%3Cscript%3Ealert(1)%3C%2Fscript%3E', '..%2F..%2Fetc', 'Mo.ses']) {
    res = await get(`/u/${bad}`, desktop);
    assert.equal(res.status, 404, bad);
    assert.ok(!(await res.text()).includes('script'), bad);
  }
});

test('the web page ships its own QR library', async () => {
  const res = await fetch(`${h.url()}/qrcode.js`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /QR Code Generator for JavaScript/);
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

  // While it rings, both people may already join the room (answering then only starts the audio).
  // Outsiders, signed-out callers and finished calls still get nothing.
  const early = await Promise.all([token(id, 'Alice'), token(id, 'Bob')]);
  assert.equal(early[0].status, 200);
  assert.equal(early[1].status, 200);
  assert.equal((await early[0].json()).room, (await early[1].json()).room);
  assert.equal((await token(id, 'Cara')).status, 403);
  assert.equal((await token(id, null)).status, 401);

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
  let accepted = false;
  a.on('call:accepted', () => (accepted = true));
  b.on('call:accepted', () => (accepted = true));
  a.emit('call:accept', { id }); // caller tries to accept their own call
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(accepted, false, 'the call is still only ringing');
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
