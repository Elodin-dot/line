require('dotenv').config({ quiet: true });
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { AccessToken, RoomServiceClient } = require('livekit-server-sdk');
const { createRoomJanitor } = require('./rooms');
const { initFromEnv } = require('./push');
const { installPage } = require('./install');
const { invitePage, cleanName } = require('./invite');
const { privacyPage, deletePage } = require('./legal');
const {
  NAME_RE,
  key,
  hashPassword,
  verifyPassword,
  createTokens,
  createLimiter,
  createMemoryUserStore,
  chooseUserStore,
  tokenIsCurrent,
} = require('./accounts');

const {
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET,
  LIVEKIT_URL,
  APP_PASSCODE = '', // now the invite code needed to create an account (optional)
  AUTH_SECRET = '', // signs sign-in tokens; defaults to something derived from the LiveKit secret
  PORT = 5000,
} = process.env;

// Long enough for a phone to be woken by a push message and open the app.
const RING_TIMEOUT_MS = Number(process.env.RING_TIMEOUT_MS) || 45000;
// How long a call waits for someone whose connection dropped to come back before it ends.
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 25000;

const missing = ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'LIVEKIT_URL'].filter(
  (k) => !process.env[k]
);
if (missing.length) {
  console.warn(
    `\n[line] Missing in .env: ${missing.join(', ')}\n` +
      '[line] The server will start, but calls cannot connect until these are set.\n'
  );
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const signingSecret =
  AUTH_SECRET ||
  (LIVEKIT_API_SECRET
    ? crypto.createHmac('sha256', LIVEKIT_API_SECRET).update('line-auth-v1').digest('hex')
    : crypto.randomBytes(32).toString('hex'));
if (!AUTH_SECRET && !LIVEKIT_API_SECRET) {
  console.warn('[line] No AUTH_SECRET: people will be signed out whenever the server restarts.');
}
const tokens = createTokens(signingSecret);

const app = express();
app.set('trust proxy', true); // behind Render and Cloudflare
const server = http.createServer(app);
const io = new Server(server);

// Push messages (Firebase). Off unless FIREBASE_SERVICE_ACCOUNT is set.
const push = initFromEnv();

// Accounts. Starts in memory so tests and early requests work; replaced by Firestore at startup.
let users = createMemoryUserStore();

app.use(express.json({ limit: '8kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Serve the LiveKit browser library from node_modules, so the page does not
// depend on a third-party CDN being reachable.
app.get('/vendor/livekit-client.js', (req, res) => {
  res.sendFile(
    path.join(__dirname, 'node_modules', 'livekit-client', 'dist', 'livekit-client.umd.js')
  );
});

/* ------------------------------------------------------------------ */
/* Live state (kept in memory: it resets whenever the server restarts) */
/* ------------------------------------------------------------------ */
const online = new Map(); // key(name) -> { name, sid }
const calls = new Map(); // callId -> { id, from, to, state: 'ringing' | 'active', timer, ... }
const userCall = new Map(); // key(name) -> callId
const contactsCache = new Map(); // key(name) -> Set of contact usernames
const blockedCache = new Map(); // key(name) -> Set of usernames this person blocked
const graceTimers = new Map(); // key(name) -> timer for a dropped connection in an active call

async function contactsOf(name) {
  const k = key(name);
  if (!contactsCache.has(k)) {
    const u = await users.get(name);
    contactsCache.set(k, new Set(u ? u.contacts : []));
  }
  return contactsCache.get(k);
}

async function blockedOf(name) {
  const k = key(name);
  if (!blockedCache.has(k)) {
    const u = await users.get(name);
    blockedCache.set(k, new Set(u ? u.blocked || [] : []));
  }
  return blockedCache.get(k);
}

function emitTo(name, event, payload) {
  const entry = online.get(key(name));
  if (entry) io.to(entry.sid).emit(event, payload);
}

// Each person only sees the presence of their own contacts.
function presenceFor(name) {
  const iBlocked = blockedCache.get(key(name)) || new Set();
  // Nobody sees the presence of someone they blocked, or of someone who blocked them.
  const list = [...(contactsCache.get(key(name)) || [])].filter(
    (c) => !iBlocked.has(c) && !(blockedCache.get(key(c)) || new Set()).has(name)
  );
  return {
    online: list.filter((c) => online.has(key(c))),
    // People who can be rung by a push message (also true while they are connected).
    reachable: list.filter((c) => push.has(c)),
  };
}

function broadcastPresence() {
  for (const entry of online.values()) io.to(entry.sid).emit('presence', presenceFor(entry.name));
}

// Tells the callee's phones to stop ringing (caller hung up, someone answered, timed out).
function pushStopRinging(call) {
  if (call.pushed) {
    call.pushed = false;
    push.notify(call.to, { type: 'cancel', callId: call.id }, { ttlMs: 30000 });
  }
}

// True when `other` has rung `name` recently (their history has an incoming call from them).
async function hasCalledMe(name, other) {
  try {
    const list = await users.history(name, 50);
    return list.some((e) => e.direction === 'in' && key(e.peer) === key(other));
  } catch (err) {
    console.warn(`[line] call-back check failed: ${err.message}`);
    return false;
  }
}

function recordHistory(call, outcome) {
  const duration = call.answeredAt ? Math.max(0, Math.round((Date.now() - call.answeredAt) / 1000)) : 0;
  const base = { id: call.id, outcome, at: call.createdAt, duration };
  const write = (who, entry) =>
    users.addHistory(who, entry).catch((e) => console.warn(`[line] history not saved: ${e.message}`));
  write(call.from, { ...base, peer: call.to, direction: 'out' });
  write(call.to, { ...base, peer: call.from, direction: 'in' });
}

// Leaves a "missed call" notification on the callee's phone (the app shows it).
function pushMissed(call) {
  push.notify(
    call.to,
    { type: 'missed', callId: call.id, caller: call.from, at: String(call.createdAt) },
    { ttlMs: 24 * 3600 * 1000 }
  );
}

// outcome: 'answered' | 'missed' | 'declined' | 'cancelled'
// missed: the callee never got to answer (nobody picked up, or the caller gave up first).
// Closes LiveKit rooms after calls end, and sweeps up any that were left behind (they bill minutes).
let janitor = null;
if (!missing.length && process.env.LIVEKIT_JANITOR !== 'off') {
  try {
    const host = LIVEKIT_URL.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
    janitor = createRoomJanitor({
      client: new RoomServiceClient(host, LIVEKIT_API_KEY, LIVEKIT_API_SECRET),
      isLive: (callId) => calls.has(callId),
    });
  } catch (err) {
    console.warn(`[line] LiveKit room cleanup is off: ${err.message}`);
  }
}

function finishCall(call, outcome, { missed = false } = {}) {
  clearTimeout(call.timer);
  for (const person of [call.from, call.to]) {
    clearTimeout(graceTimers.get(key(person)));
    graceTimers.delete(key(person));
  }
  pushStopRinging(call);
  if (missed) pushMissed(call);
  if (calls.get(call.id) === call) recordHistory(call, outcome);
  calls.delete(call.id);
  for (const person of [call.from, call.to]) {
    if (userCall.get(key(person)) === call.id) userCall.delete(key(person));
  }
  if (janitor) janitor.closeSoon(call.id);
}

/* ------------------------------------------------------------------ */
/* HTTP API                                                            */
/* ------------------------------------------------------------------ */
const signupLimiter = createLimiter({
  max: Number(process.env.SIGNUPS_PER_HOUR) || 10,
  windowMs: 3600 * 1000,
});
const loginLimiter = createLimiter({
  max: Number(process.env.LOGIN_ATTEMPTS) || 15,
  windowMs: 10 * 60 * 1000,
});

async function requireUser(req, res, next) {
  try {
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    const parsed = m && tokens.parse(m[1]);
    if (!parsed) return res.status(401).json({ error: 'Please sign in again' });
    // The account must still exist, and the token must be from this account (not an earlier one
    // that had the same name).
    const user = await users.get(parsed.u);
    if (!user || !tokenIsCurrent(user, parsed.iat)) {
      return res.status(401).json({ error: 'Please sign in again' });
    }
    req.user = parsed.u;
    next();
  } catch (err) {
    console.error('[line] sign-in check failed:', err);
    res.status(500).json({ error: 'Something went wrong on the server' });
  }
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error('[line] request failed:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Something went wrong on the server' });
  }
};

app.get('/api/config', (req, res) => {
  res.json({ inviteRequired: Boolean(APP_PASSCODE) });
});

// The page friends open to install the Android app. APK_URL is read on every request, so changing it
// on the server takes effect without a restart of the code.
app.get('/install', (req, res) => {
  res.type('html').send(installPage(process.env.APK_URL));
});

// A friend's personal link (the QR code and the Share button point here). It opens the Android app,
// or the web version. It does not check that the name exists, so it reveals nothing about accounts.
app.get('/u/:name', (req, res) => {
  const name = cleanName(req.params.name);
  if (!name) return res.status(404).type('text').send('Not found');
  const origin = `${req.protocol}://${req.get('host')}`;
  const android = /Android/i.test(req.get('user-agent') || '');
  res.set('Cache-Control', 'no-store').type('html').send(invitePage(name, { origin, android }));
});

// Public pages that Google Play asks for. PRIVACY_CONTACT_EMAIL and DEVELOPER_NAME are optional
// settings on the server (Render > Environment).
app.get('/privacy', (req, res) => {
  res
    .type('html')
    .send(privacyPage({ developer: process.env.DEVELOPER_NAME, contact: process.env.PRIVACY_CONTACT_EMAIL }));
});
app.get('/delete-account', (req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(deletePage({ developer: process.env.DEVELOPER_NAME }));
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    livekitConfigured: missing.length === 0,
    online: online.size,
    push: push.enabled,
    accounts: users.kind,
  });
});

// POST /api/signup { username, password, invite }  ->  { token, username }
app.post(
  '/api/signup',
  wrap(async (req, res) => {
    if (!signupLimiter.take(req.ip)) {
      return res.status(429).json({ error: 'Too many sign-ups from here. Try again later.' });
    }
    const { username, password, invite } = req.body || {};
    if (APP_PASSCODE && !safeEqual(invite || '', APP_PASSCODE)) {
      return res.status(401).json({ error: 'Wrong invite code' });
    }
    if (typeof username !== 'string' || !NAME_RE.test(username)) {
      return res.status(400).json({ error: 'Username: 3 to 24 letters, numbers, - or _' });
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be 8 to 128 characters' });
    }
    const made = await users.create({
      username,
      ...(await hashPassword(password)),
      contacts: [],
      createdAt: Date.now(),
    });
    if (!made) return res.status(409).json({ error: 'That username is taken' });
    res.json({ token: tokens.sign(username), username });
  })
);

// POST /api/login { username, password }  ->  { token, username }
app.post(
  '/api/login',
  wrap(async (req, res) => {
    const { username, password } = req.body || {};
    const id = `${req.ip}|${key(username || '')}`;
    if (!loginLimiter.take(id)) {
      return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    }
    const bad = () => res.status(401).json({ error: 'Wrong username or password' });
    if (typeof username !== 'string' || typeof password !== 'string' || !NAME_RE.test(username)) {
      return bad();
    }
    const user = await users.get(username);
    if (!user) {
      await hashPassword(password); // similar timing whether or not the name exists
      return bad();
    }
    if (!(await verifyPassword(password, user))) return bad();
    res.json({ token: tokens.sign(user.username), username: user.username });
  })
);

// POST /api/password { current, next }  ->  { ok: true }
// A wrong current password answers 403 (not 401), because 401 means "sign in again" to the apps.
app.post(
  '/api/password',
  requireUser,
  wrap(async (req, res) => {
    const { current, next } = req.body || {};
    if (!loginLimiter.take(`pw|${key(req.user)}`)) {
      return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    }
    if (typeof current !== 'string' || typeof next !== 'string') {
      return res.status(400).json({ error: 'Enter your current and new password' });
    }
    if (next.length < 8 || next.length > 128) {
      return res.status(400).json({ error: 'Password must be 8 to 128 characters' });
    }
    const user = await users.get(req.user);
    if (!user) return res.status(401).json({ error: 'Please sign in again' });
    if (!(await verifyPassword(current, user))) {
      return res.status(403).json({ error: 'Your current password is not right' });
    }
    if (current === next) {
      return res.status(400).json({ error: 'Choose a password different from the current one' });
    }
    await users.setPassword(user.username, await hashPassword(next));
    res.json({ ok: true });
  })
);

// POST /api/account/delete { password }  ->  { ok: true }
// Removes the account for good: the account, contacts, blocked list, call list and push addresses.
// The password is asked again so a stolen phone cannot wipe an account.
app.post(
  '/api/account/delete',
  requireUser,
  wrap(async (req, res) => {
    const { password } = req.body || {};
    if (!loginLimiter.take(`del|${key(req.user)}`)) {
      return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    }
    if (typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Enter your password to delete the account' });
    }
    const user = await users.get(req.user);
    if (!user) return res.status(401).json({ error: 'Please sign in again' });
    if (!(await verifyPassword(password, user))) {
      return res.status(403).json({ error: 'That password is not right' });
    }
    const k = key(user.username);
    await push.unregisterAll(user.username);
    await users.remove(user.username);
    contactsCache.delete(k);
    blockedCache.delete(k);
    const live = online.get(k);
    if (live) {
      const s = io.sockets.sockets.get(live.sid);
      if (s) s.disconnect(true);
    }
    console.log(`[line] account deleted: ${user.username}`);
    res.json({ ok: true });
  })
);

// GET /api/me  ->  { username, contacts }
app.get(
  '/api/me',
  requireUser,
  wrap(async (req, res) => {
    const user = await users.get(req.user);
    if (!user) return res.status(401).json({ error: 'Please sign in again' });
    contactsCache.set(key(user.username), new Set(user.contacts));
    blockedCache.set(key(user.username), new Set(user.blocked || []));
    res.json({
      username: user.username,
      contacts: [...user.contacts].sort(byName),
      blocked: [...(user.blocked || [])].sort(byName),
    });
  })
);

const byName = (a, b) => key(a).localeCompare(key(b));

// GET /api/users/search?q=mos  ->  { users: [{ username, added }] }
app.get(
  '/api/users/search',
  requireUser,
  wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2 || !/^[A-Za-z0-9_-]+$/.test(q)) return res.json({ users: [] });
    const mine = await contactsOf(req.user);
    const blocked = await blockedOf(req.user);
    const found = (await users.search(q, 12)).filter((n) => key(n) !== key(req.user));
    res.json({
      users: found.map((username) => ({
        username,
        added: mine.has(username),
        blocked: blocked.has(username),
      })),
    });
  })
);

// POST /api/contacts { username }   DELETE /api/contacts/:username   ->  { contacts }
app.post(
  '/api/contacts',
  requireUser,
  wrap(async (req, res) => {
    const wanted = String((req.body && req.body.username) || '');
    const person = NAME_RE.test(wanted) ? await users.get(wanted) : null;
    if (!person || key(person.username) === key(req.user)) {
      return res.status(404).json({ error: 'No such person' });
    }
    const mine = await contactsOf(req.user);
    if (!mine.has(person.username)) {
      await users.addContact(req.user, person.username);
      mine.add(person.username);
    }
    broadcastPresence();
    res.json({ contacts: [...mine].sort(byName) });
  })
);

app.delete(
  '/api/contacts/:username',
  requireUser,
  wrap(async (req, res) => {
    const mine = await contactsOf(req.user);
    const existing = [...mine].find((c) => key(c) === key(req.params.username));
    if (existing) {
      await users.removeContact(req.user, existing);
      mine.delete(existing);
    }
    broadcastPresence();
    res.json({ contacts: [...mine].sort(byName) });
  })
);

// GET /api/blocks  ->  { blocked }
// POST /api/blocks { username }   DELETE /api/blocks/:username  ->  { blocked, contacts }
// Blocking removes the person from your contacts. They can no longer ring you (they just hear
// "unavailable"), you cannot ring them, and neither of you sees the other online.
app.get(
  '/api/blocks',
  requireUser,
  wrap(async (req, res) => {
    res.json({ blocked: [...(await blockedOf(req.user))].sort(byName) });
  })
);

app.post(
  '/api/blocks',
  requireUser,
  wrap(async (req, res) => {
    const wanted = String((req.body && req.body.username) || '');
    const person = NAME_RE.test(wanted) ? await users.get(wanted) : null;
    if (!person || key(person.username) === key(req.user)) {
      return res.status(404).json({ error: 'No such person' });
    }
    const blocked = await blockedOf(req.user);
    if (!blocked.has(person.username)) {
      await users.block(req.user, person.username);
      blocked.add(person.username);
    }
    const mine = await contactsOf(req.user);
    const existing = [...mine].find((c) => key(c) === key(person.username));
    if (existing) {
      await users.removeContact(req.user, existing);
      mine.delete(existing);
    }
    broadcastPresence();
    res.json({ blocked: [...blocked].sort(byName), contacts: [...mine].sort(byName) });
  })
);

app.delete(
  '/api/blocks/:username',
  requireUser,
  wrap(async (req, res) => {
    const blocked = await blockedOf(req.user);
    const existing = [...blocked].find((b) => key(b) === key(req.params.username));
    if (existing) {
      await users.unblock(req.user, existing);
      blocked.delete(existing);
    }
    broadcastPresence();
    const mine = await contactsOf(req.user);
    res.json({ blocked: [...blocked].sort(byName), contacts: [...mine].sort(byName) });
  })
);

// GET /api/history  ->  { calls: [{ id, peer, direction, outcome, at, duration }] }
app.get(
  '/api/history',
  requireUser,
  wrap(async (req, res) => {
    res.json({ calls: await users.history(req.user, 50) });
  })
);

// POST /api/push/register   { token }     POST /api/push/unregister { token }
// A phone sends its Firebase token here so it can be rung when the app is closed.
function pushEndpoint(action) {
  return wrap(async (req, res) => {
    const token = String((req.body && req.body.token) || '');
    if (token.length < 20 || token.length > 4096) {
      return res.status(400).json({ error: 'Invalid token' });
    }
    if (action === 'register') await push.register(req.user, token);
    else await push.unregister(req.user, token);
    broadcastPresence();
    res.json({ ok: true, push: push.enabled });
  });
}
app.post('/api/push/register', requireUser, pushEndpoint('register'));
app.post('/api/push/unregister', requireUser, pushEndpoint('unregister'));

// POST /api/push/test
// Sends a pretend incoming call to your own phones after 10 seconds, so ringing
// with the phone locked can be tested without a second device.
app.post('/api/push/test', requireUser, (req, res) => {
  const identity = req.user;
  if (!push.has(identity)) {
    return res.status(409).json({ error: 'This phone is not registered for push yet' });
  }
  console.log(`[line] push: test call to ${identity} in 10 seconds`);
  setTimeout(() => {
    const callId = `test-${Date.now()}`;
    push.notify(identity, { type: 'incoming', callId, caller: 'Test call', ringMs: '20000' }, { ttlMs: 30000 });
    setTimeout(() => push.notify(identity, { type: 'cancel', callId }, { ttlMs: 30000 }), 22000);
  }, 10000).unref?.();
  res.json({ ok: true });
});

// GET /api/token?callId=...
// A token is only issued to someone who is part of an accepted call.
app.get(
  '/api/token',
  requireUser,
  wrap(async (req, res) => {
    if (missing.length) {
      return res
        .status(500)
        .json({ error: `Server is missing LiveKit settings: ${missing.join(', ')}` });
    }
    const identity = req.user;
    const call = calls.get(String(req.query.callId || ''));
    // Both people may join the room while it is still ringing, so answering only has to start the audio.
    const live = call && (call.state === 'active' || call.state === 'ringing');
    if (!live || (call.from !== identity && call.to !== identity)) {
      return res.status(403).json({ error: 'There is no active call for you' });
    }

    const room = `call-${call.id}`;
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, { identity, ttl: '10m' });
    at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });

    res.json({ token: await at.toJwt(), url: LIVEKIT_URL, room });
  })
);

/* ------------------------------------------------------------------ */
/* Signaling (ringing)                                                 */
/* ------------------------------------------------------------------ */
io.use(async (socket, next) => {
  try {
    const parsed = tokens.parse((socket.handshake.auth || {}).token);
    if (!parsed) return next(new Error('please sign in'));
    const user = await users.get(parsed.u);
    if (!user || !tokenIsCurrent(user, parsed.iat)) return next(new Error('please sign in'));
    socket.data.name = user.username;
    contactsCache.set(key(user.username), new Set(user.contacts));
    blockedCache.set(key(user.username), new Set(user.blocked || []));
    next();
  } catch (err) {
    console.error('[line] socket sign-in failed:', err);
    next(new Error('server error'));
  }
});

io.on('connection', (socket) => {
  const name = socket.data.name;
  const k = key(name);

  // The same person opened a second tab: the newer one wins.
  const existing = online.get(k);
  if (existing) {
    const old = io.sockets.sockets.get(existing.sid);
    if (old) {
      // Mark it first, so closing it does not end a call the new connection takes over.
      old.data.replaced = true;
      old.emit('session:replaced');
      old.disconnect(true);
    }
  }
  online.set(k, { name, sid: socket.id });
  // Back after a drop in the middle of a call: stop the countdown that would have ended it.
  if (graceTimers.has(k)) {
    clearTimeout(graceTimers.get(k));
    graceTimers.delete(k);
  }
  broadcastPresence();

  // The app measures its connection by timing this round trip.
  socket.on('net:ping', (ack) => {
    if (typeof ack === 'function') ack();
  });

  // After a drop the app asks whether its call is still on.
  socket.on('call:sync', (data) => {
    const call = calls.get(data && data.id);
    if (call && call.state === 'active' && (call.from === name || call.to === name)) {
      socket.emit('call:resumed', { id: call.id, peer: call.from === name ? call.to : call.from });
    } else {
      socket.emit('call:ended', { id: String((data && data.id) || ''), reason: 'gone', peer: '' });
    }
  });

  // A phone woken by a push message connects after the call started: ring it now.
  const pending = calls.get(userCall.get(k));
  if (pending && pending.state === 'ringing' && pending.to === name) {
    socket.emit('call:incoming', { id: pending.id, from: pending.from });
  }

  socket.on('call:invite', async (data) => {
    const wanted = String((data && data.to) || '');
    let callee = null;
    try {
      callee = NAME_RE.test(wanted) ? await users.get(wanted) : null;
    } catch (err) {
      console.error('[line] invite lookup failed:', err);
    }
    const mine = contactsCache.get(k) || new Set();
    if (!callee || key(callee.username) === k) {
      return socket.emit('call:unavailable', { to: wanted, reason: 'invalid' });
    }
    // Blocking works both ways. A blocked caller is told nothing except "unavailable".
    if ((callee.blocked || []).some((b) => key(b) === k)) {
      return socket.emit('call:unavailable', { to: wanted, reason: 'offline' });
    }
    if ((blockedCache.get(k) || new Set()).has(callee.username)) {
      return socket.emit('call:unavailable', { to: callee.username, reason: 'blocked' });
    }
    // You can ring your contacts, and call back anyone who has rung you (even if missed).
    if (!mine.has(callee.username) && !(await hasCalledMe(name, callee.username))) {
      return socket.emit('call:unavailable', { to: wanted, reason: 'invalid' });
    }
    const calleeName = callee.username;
    if (userCall.has(k)) return socket.emit('call:unavailable', { to: calleeName, reason: 'you-busy' });
    // Not connected is fine if the phone can be woken by a push message.
    if (!online.has(key(calleeName)) && !push.has(calleeName)) {
      return socket.emit('call:unavailable', { to: calleeName, reason: 'offline' });
    }
    if (userCall.has(key(calleeName))) {
      return socket.emit('call:unavailable', { to: calleeName, reason: 'busy' });
    }

    const call = {
      id: crypto.randomBytes(8).toString('hex'),
      from: name,
      to: calleeName,
      state: 'ringing',
      createdAt: Date.now(),
      answeredAt: 0,
      timer: null,
    };
    call.timer = setTimeout(() => {
      if (calls.get(call.id) !== call || call.state !== 'ringing') return;
      emitTo(call.from, 'call:missed', { id: call.id, role: 'caller', peer: call.to });
      emitTo(call.to, 'call:missed', { id: call.id, role: 'callee', peer: call.from });
      finishCall(call, 'missed', { missed: true });
    }, RING_TIMEOUT_MS);

    calls.set(call.id, call);
    userCall.set(k, call.id);
    userCall.set(key(calleeName), call.id);

    socket.emit('call:ringing', { id: call.id, to: calleeName });
    emitTo(calleeName, 'call:incoming', { id: call.id, from: name });

    if (push.has(calleeName)) {
      call.pushed = true;
      push.notify(
        calleeName,
        { type: 'incoming', callId: call.id, caller: name, ringMs: String(RING_TIMEOUT_MS) },
        { ttlMs: RING_TIMEOUT_MS }
      );
    }
  });

  socket.on('call:accept', (data) => {
    const call = calls.get(data && data.id);
    if (!call || call.to !== name || call.state !== 'ringing') return;
    call.state = 'active';
    call.answeredAt = Date.now();
    clearTimeout(call.timer);
    pushStopRinging(call);
    emitTo(call.from, 'call:accepted', { id: call.id, peer: call.to });
    emitTo(call.to, 'call:accepted', { id: call.id, peer: call.from });
    // Whoever you talk to becomes a contact, so you can call back.
    for (const [a, b] of [
      [call.from, call.to],
      [call.to, call.from],
    ]) {
      const set = contactsCache.get(key(a));
      if (set && !set.has(b)) {
        set.add(b);
        users.addContact(a, b).catch((e) => console.warn(`[line] contact not saved: ${e.message}`));
      }
    }
    broadcastPresence();
  });

  socket.on('call:decline', (data) => {
    const call = calls.get(data && data.id);
    if (!call || call.to !== name || call.state !== 'ringing') return;
    emitTo(call.from, 'call:declined', { id: call.id, peer: call.to });
    finishCall(call, 'declined');
  });

  socket.on('call:cancel', (data) => {
    const call = calls.get(data && data.id);
    if (!call || call.from !== name) return;
    if (call.state === 'active') {
      // Cancel pressed at the very moment the other person answered: treat it as hanging up.
      emitTo(call.to, 'call:ended', { id: call.id, reason: 'hangup', peer: name });
      finishCall(call, 'answered');
    } else {
      emitTo(call.to, 'call:cancelled', { id: call.id, peer: call.from });
      finishCall(call, 'cancelled', { missed: call.state === 'ringing' });
    }
  });

  socket.on('call:end', (data) => {
    const call = calls.get(data && data.id);
    if (!call || (call.from !== name && call.to !== name)) return;
    const other = call.from === name ? call.to : call.from;
    emitTo(other, 'call:ended', { id: call.id, reason: 'hangup', peer: name });
    finishCall(call, call.state === 'active' ? 'answered' : 'cancelled', {
      missed: call.state === 'ringing' && call.from === name,
    });
  });

  socket.on('disconnect', () => {
    // Replaced by a newer connection from the same person: that one carries on.
    if (socket.data.replaced) return;

    const entry = online.get(k);
    if (entry && entry.sid === socket.id) online.delete(k);

    const call = calls.get(userCall.get(k));
    // A callee who can be rung by push keeps ringing while the app reconnects.
    const stillRingingByPush =
      call && call.state === 'ringing' && call.to === name && call.pushed;
    if (call && !stillRingingByPush) {
      const other = call.from === name ? call.to : call.from;
      if (call.state === 'active') {
        // A dropped connection often comes straight back (mobile data, Wi-Fi to data), and the
        // audio goes through LiveKit, not here, so give it time before ending the call.
        clearTimeout(graceTimers.get(k));
        graceTimers.set(
          k,
          setTimeout(() => {
            graceTimers.delete(k);
            if (calls.get(call.id) !== call || call.state !== 'active') return;
            emitTo(other, 'call:ended', { id: call.id, reason: 'disconnected', peer: name });
            finishCall(call, 'answered');
          }, RECONNECT_GRACE_MS)
        );
      } else if (call.from === name) {
        emitTo(other, 'call:cancelled', { id: call.id, peer: name });
        finishCall(call, 'cancelled', { missed: call.state === 'ringing' });
      } else {
        emitTo(other, 'call:declined', { id: call.id, peer: name });
        finishCall(call, 'declined');
      }
    }
    broadcastPresence();
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`[line] running on http://localhost:${PORT}`);
    if (!APP_PASSCODE) {
      console.log('[line] APP_PASSCODE is not set: anyone can create an account.');
    }
  });

  // Choose where accounts live, then load saved phone tokens.
  (async () => {
    users = await chooseUserStore(push.firestore);
    await push.load();
    console.log(
      `[line] accounts: ${users.kind}; push: ${push.enabled ? `on (${push.store.kind} tokens)` : 'off'}; room cleanup: ${janitor ? 'on' : 'off'}`
    );
    if (janitor) janitor.start();
    broadcastPresence();
  })().catch((err) => console.error('[line] startup failed:', err));
}

module.exports = {
  server,
  io,
  push,
  tokens,
  get users() {
    return users;
  },
};
