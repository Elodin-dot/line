'use strict';
/**
 * Push notifications (Firebase Cloud Messaging), so a phone can ring when the
 * app is closed or the screen is locked.
 *
 * - Each phone sends its FCM token to /api/push/register. Tokens are kept in
 *   Firestore, so they survive Render restarts and sleeps. (Without Firestore
 *   they are kept in memory and phones must re-register after a restart.)
 * - Push is OFF unless FIREBASE_SERVICE_ACCOUNT is set. The web app and the
 *   calling flow work the same without it.
 */

const key = (name) => String(name).toLowerCase();

/* ---------------- token stores ---------------- */
// A store keeps `name -> tokens`. Interface: loadAll(), add(name, token), remove(name, token)
function createMemoryStore() {
  const data = new Map(); // key(name) -> { name, tokens: Set }
  return {
    kind: 'memory',
    async loadAll() {
      return [...data.values()].map((e) => ({ name: e.name, tokens: [...e.tokens] }));
    },
    async add(name, token) {
      const e = data.get(key(name)) || { name, tokens: new Set() };
      e.tokens.add(token);
      data.set(key(name), e);
    },
    async remove(name, token) {
      const e = data.get(key(name));
      if (e) e.tokens.delete(token);
    },
    async removeAll(name) {
      data.delete(key(name));
    },
  };
}

function createFirestoreStore(db, FieldValue) {
  const col = db.collection('pushTokens');
  return {
    kind: 'firestore',
    async loadAll() {
      const snap = await col.get();
      return snap.docs.map((d) => ({
        name: d.data().name || d.id,
        tokens: Array.isArray(d.data().tokens) ? d.data().tokens : [],
      }));
    },
    async add(name, token) {
      await col.doc(key(name)).set({ name, tokens: FieldValue.arrayUnion(token) }, { merge: true });
    },
    async remove(name, token) {
      await col.doc(key(name)).set({ name, tokens: FieldValue.arrayRemove(token) }, { merge: true });
    },
    async removeAll(name) {
      await col.doc(key(name)).delete();
    },
  };
}

// If the main store fails (for example Firestore is not created yet), keep going
// in memory and say so once, so calls never break because of storage.
function createResilientStore(primary, fallback, log) {
  let failed = false;
  const run = async (method, ...args) => {
    if (!failed) {
      try {
        return await primary[method](...args);
      } catch (err) {
        failed = true;
        log.warn(
          `[line] Token storage (${primary.kind}) failed: ${err.message}\n` +
            '[line] Using memory instead. Phones must open the app again after a server restart.'
        );
      }
    }
    return fallback[method](...args);
  };
  return {
    get kind() {
      return failed ? fallback.kind : primary.kind;
    },
    loadAll: () => run('loadAll'),
    add: (n, t) => run('add', n, t),
    remove: (n, t) => run('remove', n, t),
    removeAll: (n) => run('removeAll', n),
  };
}

/* ---------------- FCM sender ---------------- */
// send(tokens, data, { ttlMs }) -> { invalid: [tokens that no longer exist], sent, failures: [codes] }
function createFcmSender(messaging) {
  return async function send(tokens, data, { ttlMs = 45000 } = {}) {
    const res = await messaging.sendEachForMulticast({
      tokens,
      data, // data-only: the app builds the ringing screen itself
      android: { priority: 'high', ttl: ttlMs },
    });
    const invalid = [];
    const failures = []; // error codes only, never the tokens
    res.responses.forEach((r, i) => {
      const code = r.error && r.error.code;
      if (!r.success) failures.push(code || 'unknown');
      if (
        !r.success &&
        (code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token')
      ) {
        invalid.push(tokens[i]);
      }
    });
    return { invalid, sent: res.successCount, failures };
  };
}

/* ---------------- the push manager ---------------- */
function createPush({ sender = null, store = createMemoryStore(), log = console } = {}) {
  const tokens = new Map(); // key(name) -> Set(token)
  const info = (m) => (typeof log.log === 'function' ? log.log(m) : undefined);

  const push = {
    sender,
    store,
    get enabled() {
      return Boolean(push.sender);
    },

    async load() {
      try {
        for (const e of await push.store.loadAll()) {
          tokens.set(key(e.name), new Set(e.tokens));
        }
      } catch (err) {
        log.warn(`[line] Could not load push tokens: ${err.message}`);
      }
    },

    async register(name, token) {
      const set = tokens.get(key(name)) || new Set();
      const isNew = !set.has(token);
      set.add(token);
      tokens.set(key(name), set);
      if (isNew) {
        info(`[line] push: phone registered for ${name} (${set.size} phone${set.size === 1 ? '' : 's'})`);
        await push.store.add(name, token).catch((e) => log.warn(`[line] ${e.message}`));
      }
      return isNew;
    },

    /** Forgets every phone of this person (used when the account is deleted). */
    async unregisterAll(name) {
      tokens.delete(key(name));
      await push.store.removeAll(name).catch((e) => log.warn(`[line] ${e.message}`));
    },

    async unregister(name, token) {
      const set = tokens.get(key(name));
      if (!set || !set.delete(token)) return false;
      await push.store.remove(name, token).catch((e) => log.warn(`[line] ${e.message}`));
      return true;
    },

    /** True when push is on and this person has at least one registered phone. */
    has(name) {
      const set = tokens.get(key(name));
      return push.enabled && Boolean(set && set.size);
    },

    reachable(people) {
      return people.filter((n) => push.has(n));
    },

    /** Sends a data message to all of a person's phones. Never throws. */
    async notify(name, data, { ttlMs } = {}) {
      if (!push.has(name)) return;
      const list = [...tokens.get(key(name))];
      try {
        const out = (await push.sender(list, data, { ttlMs })) || {};
        const bad = out.failures || [];
        info(
          `[line] push: ${data.type} to ${name}: ${out.sent ?? list.length - bad.length} sent, ` +
            `${bad.length} failed${bad.length ? ` (${[...new Set(bad)].join(', ')})` : ''}`
        );
        for (const t of out.invalid || []) await push.unregister(name, t);
      } catch (err) {
        log.warn(`[line] Push to ${name} failed: ${err.message}`);
      }
    },
  };
  return push;
}

/* ---------------- setup from environment ---------------- */
function parseServiceAccount(raw) {
  const text = String(raw).trim();
  const json = text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8');
  return JSON.parse(json);
}

function initFromEnv(env = process.env, log = console) {
  const raw = env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return createPush({ log });
  try {
    const { initializeApp, getApps, getApp, cert } = require('firebase-admin/app');
    const { getMessaging } = require('firebase-admin/messaging');
    const { getFirestore, FieldValue } = require('firebase-admin/firestore');

    const app = getApps().length
      ? getApp()
      : initializeApp({ credential: cert(parseServiceAccount(raw)) });
    const memory = createMemoryStore();
    const store =
      env.PUSH_STORE === 'memory'
        ? memory
        : createResilientStore(createFirestoreStore(getFirestore(app), FieldValue), memory, log);
    const out = createPush({ sender: createFcmSender(getMessaging(app)), store, log });
    out.firestore = { db: getFirestore(app), FieldValue }; // reused by the accounts store
    return out;
  } catch (err) {
    log.warn(`[line] FIREBASE_SERVICE_ACCOUNT could not be used (${err.message}). Push is off.`);
    return createPush({ log });
  }
}

module.exports = {
  createPush,
  createMemoryStore,
  createFirestoreStore,
  createResilientStore,
  createFcmSender,
  initFromEnv,
  parseServiceAccount,
};
