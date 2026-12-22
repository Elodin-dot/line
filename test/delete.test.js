// Deleting an account, and the two public pages Google Play asks for.
process.env.LIVEKIT_API_KEY = 'testkey';
process.env.LIVEKIT_API_SECRET = 'testsecret-testsecret-testsecret-1234';
process.env.LIVEKIT_URL = 'wss://example.livekit.cloud';
process.env.APP_PASSCODE = 'pw';
process.env.SIGNUPS_PER_HOUR = '1000';
delete process.env.FIREBASE_SERVICE_ACCOUNT;

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const { createPush, createMemoryStore } = require('../push');
const { privacyPage, deletePage, cleanEmail } = require('../legal');

test.before(async () => {
  await h.start();
  await h.makeFriends(['Ann', 'Ben', 'Cyd']);
});
test.after(() => h.stop());

const del = (as, body) => h.api('POST', '/api/account/delete', body, as);

test('deleting needs the right password, and a wrong one changes nothing', async () => {
  assert.equal((await h.api('POST', '/api/account/delete', { password: h.PASSWORD })).status, 401, 'signed out');
  assert.equal((await del('Ann', {})).status, 400);
  assert.equal((await del('Ann', { password: 'not-the-password' })).status, 403);
  assert.equal((await h.api('GET', '/api/me', null, 'Ann')).status, 200, 'still there');
});

test('a deleted account cannot sign in, and its old sign-in stops working everywhere', async () => {
  const oldToken = h.tokenOf.Ben;
  const socket = await h.login('Ben');
  const gone = new Promise((resolve) => socket.once('disconnect', resolve));

  const res = await del('Ben', { password: h.PASSWORD });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  await gone; // the open connection is closed

  assert.equal((await h.api('POST', '/api/login', { username: 'Ben', password: h.PASSWORD })).status, 401);
  assert.equal((await h.api('GET', '/api/me', null, 'Ben')).status, 401);
  assert.equal(await h.rejected(oldToken), 'please sign in');
  const search = await (await h.api('GET', '/api/users/search?q=Be', null, 'Ann')).json();
  assert.ok(!JSON.stringify(search).includes('Ben'), 'not found by search');
});

test('other people no longer see the deleted name in their contacts', async () => {
  const me = await (await h.api('GET', '/api/me', null, 'Cyd')).json();
  assert.ok(!me.contacts.map((c) => c.toLowerCase()).includes('ben'), JSON.stringify(me));
  assert.ok(me.contacts.map((c) => c.toLowerCase()).includes('ann'));
});

test('a new person who takes a deleted name is not reachable with the old sign-in', async () => {
  const oldToken = h.tokenOf.Ben;
  await new Promise((r) => setTimeout(r, 5)); // the new account is created after the old token was issued
  const again = await h.signup('Ben');
  assert.notEqual(again, oldToken);
  assert.equal((await fetch(`${h.url()}/api/me`, { headers: { authorization: `Bearer ${oldToken}` } })).status, 401);
  assert.equal((await fetch(`${h.url()}/api/me`, { headers: { authorization: `Bearer ${again}` } })).status, 200);
  assert.equal(await h.rejected(oldToken), 'please sign in');
});

test('deleting forgets every phone of the person', async () => {
  const store = createMemoryStore();
  const push = createPush({ store, log: { warn() {}, log() {} } });
  await push.register('Dee', 'token-1');
  await push.register('Dee', 'token-2');
  await push.register('Eli', 'token-3');
  await push.unregisterAll('Dee');
  assert.deepEqual(await store.loadAll(), [{ name: 'Eli', tokens: ['token-3'] }]);
});

test('the privacy page is public and says what Line keeps and how to delete', async () => {
  const res = await fetch(`${h.url()}/privacy`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /html/);
  const html = await res.text();
  for (const phrase of ['Privacy policy', 'does not record calls', 'LiveKit', 'Firebase', 'Delete account', '/delete-account']) {
    assert.ok(html.includes(phrase), `mentions ${phrase}`);
  }
  assert.ok(html.includes('developer contact shown on the Line page'), 'no email set yet');
});

test('the contact email and developer name come from settings and are escaped', () => {
  assert.equal(cleanEmail('dan@example.com'), 'dan@example.com');
  assert.equal(cleanEmail('not an email'), null);
  assert.equal(cleanEmail('<script>@x.com'), null);
  const html = privacyPage({ developer: '<b>Dan</b>', contact: 'dan@example.com' });
  assert.ok(html.includes('mailto:dan@example.com'));
  assert.ok(!html.includes('<b>Dan</b>'), 'name is escaped');
  assert.ok(html.includes('&lt;b&gt;Dan&lt;/b&gt;'));
  assert.ok(!privacyPage({ contact: 'javascript:alert(1)' }).includes('javascript:'));
});

test('the web deletion page works without the app', async () => {
  const res = await fetch(`${h.url()}/delete-account`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('Delete my account') && html.includes('/api/account/delete') && html.includes('/api/login'));
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(deletePage().includes('Privacy policy'));
});
