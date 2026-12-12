require('dotenv').config({ quiet: true });
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { AccessToken } = require('livekit-server-sdk');

const {
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET,
  LIVEKIT_URL,
  APP_PASSCODE = '',
  PORT = 5000,
  CONTACTS = 'Daniel,Moses,John',
} = process.env;

const RING_TIMEOUT_MS = Number(process.env.RING_TIMEOUT_MS) || 30000;
const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

// The people who can use the app. Set CONTACTS in .env to change them,
// for example CONTACTS=Daniel,Moses,John,Esther
const PEOPLE = CONTACTS.split(',')
  .map((n) => n.trim())
  .filter((n) => NAME_RE.test(n));

const missing = ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'LIVEKIT_URL'].filter(
  (k) => !process.env[k]
);
if (missing.length) {
  console.warn(
    `\n[line] Missing in .env: ${missing.join(', ')}\n` +
      '[line] The server will start, but calls cannot connect until these are set.\n'
  );
}

const key = (name) => String(name).toLowerCase();
const canonical = (name) => PEOPLE.find((p) => key(p) === key(name || ''));

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);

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
const calls = new Map(); // callId -> { id, from, to, state: 'ringing' | 'active', timer }
const userCall = new Map(); // key(name) -> callId

function emitTo(name, event, payload) {
  const entry = online.get(key(name));
  if (entry) io.to(entry.sid).emit(event, payload);
}

function broadcastPresence() {
  io.emit('presence', { online: [...online.values()].map((u) => u.name) });
}

function finishCall(call) {
  clearTimeout(call.timer);
  calls.delete(call.id);
  for (const person of [call.from, call.to]) {
    if (userCall.get(key(person)) === call.id) userCall.delete(key(person));
  }
}

/* ------------------------------------------------------------------ */
/* HTTP API                                                            */
/* ------------------------------------------------------------------ */
app.get('/api/config', (req, res) => {
  res.json({ passcodeRequired: Boolean(APP_PASSCODE), people: PEOPLE });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, livekitConfigured: missing.length === 0, online: online.size });
});

// GET /api/token?callId=...&identity=Daniel
// A token is only issued to someone who is part of an accepted call.
app.get('/api/token', async (req, res) => {
  try {
    if (missing.length) {
      return res
        .status(500)
        .json({ error: `Server is missing LiveKit settings: ${missing.join(', ')}` });
    }
    if (APP_PASSCODE && !safeEqual(req.get('x-passcode') || '', APP_PASSCODE)) {
      return res.status(401).json({ error: 'Wrong passcode' });
    }

    const identity = canonical(String(req.query.identity || ''));
    if (!identity) return res.status(400).json({ error: 'Unknown user' });

    const call = calls.get(String(req.query.callId || ''));
    if (!call || call.state !== 'active' || (call.from !== identity && call.to !== identity)) {
      return res.status(403).json({ error: 'There is no active call for you' });
    }

    const room = `call-${call.id}`;
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, { identity, ttl: '10m' });
    at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });

    res.json({ token: await at.toJwt(), url: LIVEKIT_URL, room });
  } catch (err) {
    console.error('[line] token error:', err);
    res.status(500).json({ error: 'Could not create call token' });
  }
});

/* ------------------------------------------------------------------ */
/* Signaling (ringing)                                                 */
/* ------------------------------------------------------------------ */
io.use((socket, next) => {
  const { identity, passcode } = socket.handshake.auth || {};
  const name = canonical(identity);
  if (!name) return next(new Error('unknown user'));
  if (APP_PASSCODE && !safeEqual(passcode || '', APP_PASSCODE)) {
    return next(new Error('wrong passcode'));
  }
  socket.data.name = name;
  next();
});

io.on('connection', (socket) => {
  const name = socket.data.name;
  const k = key(name);

  // The same person opened a second tab: the newer one wins.
  const existing = online.get(k);
  if (existing) {
    const old = io.sockets.sockets.get(existing.sid);
    if (old) {
      old.emit('session:replaced');
      old.disconnect(true);
    }
  }
  online.set(k, { name, sid: socket.id });
  broadcastPresence();

  socket.on('call:invite', (data) => {
    const callee = canonical(data && data.to);
    if (!callee || key(callee) === k) {
      return socket.emit('call:unavailable', { to: data && data.to, reason: 'invalid' });
    }
    if (userCall.has(k)) return socket.emit('call:unavailable', { to: callee, reason: 'you-busy' });
    if (!online.has(key(callee))) {
      return socket.emit('call:unavailable', { to: callee, reason: 'offline' });
    }
    if (userCall.has(key(callee))) {
      return socket.emit('call:unavailable', { to: callee, reason: 'busy' });
    }

    const call = {
      id: crypto.randomBytes(8).toString('hex'),
      from: name,
      to: callee,
      state: 'ringing',
      timer: null,
    };
    call.timer = setTimeout(() => {
      if (calls.get(call.id) !== call || call.state !== 'ringing') return;
      emitTo(call.from, 'call:missed', { id: call.id, role: 'caller', peer: call.to });
      emitTo(call.to, 'call:missed', { id: call.id, role: 'callee', peer: call.from });
      finishCall(call);
    }, RING_TIMEOUT_MS);

    calls.set(call.id, call);
    userCall.set(k, call.id);
    userCall.set(key(callee), call.id);

    socket.emit('call:ringing', { id: call.id, to: callee });
    emitTo(callee, 'call:incoming', { id: call.id, from: name });
  });

  socket.on('call:accept', (data) => {
    const call = calls.get(data && data.id);
    if (!call || call.to !== name || call.state !== 'ringing') return;
    call.state = 'active';
    clearTimeout(call.timer);
    emitTo(call.from, 'call:accepted', { id: call.id, peer: call.to });
    emitTo(call.to, 'call:accepted', { id: call.id, peer: call.from });
  });

  socket.on('call:decline', (data) => {
    const call = calls.get(data && data.id);
    if (!call || call.to !== name || call.state !== 'ringing') return;
    emitTo(call.from, 'call:declined', { id: call.id, peer: call.to });
    finishCall(call);
  });

  socket.on('call:cancel', (data) => {
    const call = calls.get(data && data.id);
    if (!call || call.from !== name || call.state !== 'ringing') return;
    emitTo(call.to, 'call:cancelled', { id: call.id, peer: call.from });
    finishCall(call);
  });

  socket.on('call:end', (data) => {
    const call = calls.get(data && data.id);
    if (!call || (call.from !== name && call.to !== name)) return;
    const other = call.from === name ? call.to : call.from;
    emitTo(other, 'call:ended', { id: call.id, reason: 'hangup', peer: name });
    finishCall(call);
  });

  socket.on('disconnect', () => {
    const entry = online.get(k);
    if (entry && entry.sid === socket.id) online.delete(k);

    const call = calls.get(userCall.get(k));
    if (call) {
      const other = call.from === name ? call.to : call.from;
      if (call.state === 'active') {
        emitTo(other, 'call:ended', { id: call.id, reason: 'disconnected', peer: name });
      } else if (call.from === name) {
        emitTo(other, 'call:cancelled', { id: call.id, peer: name });
      } else {
        emitTo(other, 'call:declined', { id: call.id, peer: name });
      }
      finishCall(call);
    }
    broadcastPresence();
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`[line] running on http://localhost:${PORT}`);
    console.log(`[line] people: ${PEOPLE.join(', ')}`);
    if (!APP_PASSCODE) {
      console.log('[line] APP_PASSCODE is not set: anyone with the link can use the app.');
    }
  });
}

module.exports = { server, io };
