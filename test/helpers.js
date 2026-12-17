// Shared by the server tests. Set the environment variables BEFORE requiring this file.
const { io: connectClient } = require('socket.io-client');
const srv = require('../server');

const PASSWORD = 'password123';
const INVITE = 'pw';
const open = [];
const tokenOf = {}; // username -> sign-in token
let base = '';

async function start() {
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${srv.server.address().port}`;
  return base;
}

async function stop() {
  open.forEach((s) => s.disconnect());
  srv.io.close();
  await new Promise((resolve) => srv.server.close(resolve));
}

const url = () => base;

/** JSON request. `as` is a username whose token to send, or null for none. */
function api(method, path, body, as) {
  const headers = { 'content-type': 'application/json' };
  if (as && tokenOf[as]) headers.authorization = `Bearer ${tokenOf[as]}`;
  return fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

async function signup(username) {
  const res = await api('POST', '/api/signup', { username, password: PASSWORD, invite: INVITE });
  if (res.status !== 200) throw new Error(`signup ${username}: ${res.status} ${await res.text()}`);
  tokenOf[username] = (await res.json()).token;
  return tokenOf[username];
}

/** Creates the people and makes each of them a contact of the others. */
async function makeFriends(names) {
  for (const n of names) await signup(n);
  for (const a of names) {
    for (const b of names) {
      if (a !== b) await api('POST', '/api/contacts', { username: b }, a);
    }
  }
}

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

/** Opens a signaling connection for someone who already has an account. */
async function login(username) {
  const socket = connectClient(base, { auth: { token: tokenOf[username] }, reconnection: false });
  open.push(socket);
  await waitFor(socket, 'connect');
  return socket;
}

async function rejected(token) {
  const socket = connectClient(base, { auth: { token }, reconnection: false });
  open.push(socket);
  const err = await new Promise((resolve) => socket.once('connect_error', resolve));
  socket.disconnect();
  return err.message;
}

module.exports = {
  ...srv,
  PASSWORD,
  INVITE,
  tokenOf,
  start,
  stop,
  url,
  api,
  signup,
  makeFriends,
  waitFor,
  until,
  login,
  rejected,
  open,
};
