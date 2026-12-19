// Accounts for Line: usernames, passwords, sign-in tokens, contacts and call history.
// Stored in Firestore when Firebase is configured, otherwise in memory (lost on restart).
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

const NAME_RE = /^[A-Za-z0-9_-]{3,24}$/;
const key = (name) => String(name).toLowerCase();

/* ---------------- passwords ---------------- */
async function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = await scrypt(String(password), salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

async function verifyPassword(password, record) {
  const hash = await scrypt(String(password), Buffer.from(record.salt, 'hex'), 64);
  const want = Buffer.from(record.hash, 'hex');
  return hash.length === want.length && crypto.timingSafeEqual(hash, want);
}

/* ---------------- sign-in tokens (HMAC signed, no database lookup) ---------------- */
const b64 = (buf) => Buffer.from(buf).toString('base64url');

function createTokens(secret, ttlMs = 30 * 24 * 3600 * 1000) {
  const sig = (body) => crypto.createHmac('sha256', secret).update(body).digest();
  return {
    sign(username, now = Date.now()) {
      const body = b64(JSON.stringify({ u: username, exp: now + ttlMs }));
      return `l1.${body}.${b64(sig(body))}`;
    },
    /** Returns the username, or null when the token is wrong, tampered with or expired. */
    verify(token, now = Date.now()) {
      const parts = String(token || '').split('.');
      if (parts.length !== 3 || parts[0] !== 'l1') return null;
      const want = sig(parts[1]);
      let got;
      try {
        got = Buffer.from(parts[2], 'base64url');
      } catch {
        return null;
      }
      if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
      try {
        const { u, exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return typeof u === 'string' && NAME_RE.test(u) && exp > now ? u : null;
      } catch {
        return null;
      }
    },
  };
}

/* ---------------- a small in-memory rate limiter ---------------- */
function createLimiter({ max, windowMs }) {
  const hits = new Map();
  return {
    /** True when this try is allowed. */
    take(id, now = Date.now()) {
      const recent = (hits.get(id) || []).filter((t) => now - t < windowMs);
      if (recent.length >= max) {
        hits.set(id, recent);
        return false;
      }
      recent.push(now);
      hits.set(id, recent);
      if (hits.size > 5000) {
        for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
      }
      return true;
    },
  };
}

/* ---------------- stores ---------------- */
// A user record is { username, salt, hash, contacts: [usernames], blocked: [usernames], createdAt }.
// A history entry is { id, peer, direction: 'in' | 'out', outcome, at, duration }.
function createMemoryUserStore() {
  const users = new Map();
  const history = new Map();
  const copy = (u) => ({ ...u, contacts: [...u.contacts], blocked: [...u.blocked] });
  return {
    kind: 'memory',
    async get(name) {
      const u = users.get(key(name));
      return u ? copy(u) : null;
    },
    async create(rec) {
      if (users.has(key(rec.username))) return false;
      users.set(key(rec.username), {
        ...rec,
        contacts: new Set(rec.contacts || []),
        blocked: new Set(rec.blocked || []),
      });
      return true;
    },
    async search(prefix, limit = 10) {
      const p = key(prefix);
      return [...users.values()]
        .filter((u) => key(u.username).startsWith(p))
        .map((u) => u.username)
        .sort((a, b) => key(a).localeCompare(key(b)))
        .slice(0, limit);
    },
    async addContact(name, contact) {
      const u = users.get(key(name));
      if (u) u.contacts.add(contact);
    },
    async removeContact(name, contact) {
      const u = users.get(key(name));
      if (!u) return;
      for (const c of [...u.contacts]) if (key(c) === key(contact)) u.contacts.delete(c);
    },
    async setPassword(name, cred) {
      const u = users.get(key(name));
      if (u) {
        u.salt = cred.salt;
        u.hash = cred.hash;
      }
    },
    async block(name, other) {
      const u = users.get(key(name));
      if (u) u.blocked.add(other);
    },
    async unblock(name, other) {
      const u = users.get(key(name));
      if (!u) return;
      for (const b of [...u.blocked]) if (key(b) === key(other)) u.blocked.delete(b);
    },
    async addHistory(name, entry) {
      const list = history.get(key(name)) || [];
      list.push(entry);
      history.set(key(name), list);
    },
    async history(name, limit = 50) {
      return [...(history.get(key(name)) || [])].sort((a, b) => b.at - a.at).slice(0, limit);
    },
  };
}

function createFirestoreUserStore(db, FieldValue) {
  const col = db.collection('users');
  const doc = (name) => col.doc(key(name));
  return {
    kind: 'firestore',
    async probe() {
      await col.limit(1).get(); // fails here when the database was never created
    },
    async get(name) {
      const snap = await doc(name).get();
      if (!snap.exists) return null;
      const d = snap.data();
      return {
        ...d,
        contacts: Array.isArray(d.contacts) ? d.contacts : [],
        blocked: Array.isArray(d.blocked) ? d.blocked : [],
      };
    },
    async create(rec) {
      try {
        await doc(rec.username).create({
          ...rec,
          usernameLower: key(rec.username),
          contacts: rec.contacts || [],
          blocked: rec.blocked || [],
        });
        return true;
      } catch (err) {
        if (err && (err.code === 6 || /already exists/i.test(err.message || ''))) return false;
        throw err;
      }
    },
    async search(prefix, limit = 10) {
      const p = key(prefix);
      const snap = await col
        .where('usernameLower', '>=', p)
        .where('usernameLower', '<', p + '\uf8ff')
        .limit(limit)
        .get();
      return snap.docs.map((d) => d.data().username);
    },
    async addContact(name, contact) {
      await doc(name).set({ contacts: FieldValue.arrayUnion(contact) }, { merge: true });
    },
    async removeContact(name, contact) {
      await doc(name).set({ contacts: FieldValue.arrayRemove(contact) }, { merge: true });
    },
    async setPassword(name, cred) {
      await doc(name).set({ salt: cred.salt, hash: cred.hash }, { merge: true });
    },
    async block(name, other) {
      await doc(name).set({ blocked: FieldValue.arrayUnion(other) }, { merge: true });
    },
    async unblock(name, other) {
      await doc(name).set({ blocked: FieldValue.arrayRemove(other) }, { merge: true });
    },
    async addHistory(name, entry) {
      await doc(name).collection('history').doc(entry.id).set(entry);
    },
    async history(name, limit = 50) {
      const snap = await doc(name).collection('history').orderBy('at', 'desc').limit(limit).get();
      return snap.docs.map((d) => d.data());
    },
  };
}

/** Picks Firestore when push.js set it up and it works, otherwise memory. */
async function chooseUserStore(firestore, log = console) {
  if (firestore) {
    try {
      const store = createFirestoreUserStore(firestore.db, firestore.FieldValue);
      await store.probe();
      return store;
    } catch (err) {
      log.warn(
        `[line] accounts: Firestore is not usable (${err.message}). Using MEMORY: accounts will be ` +
          'lost whenever the server restarts.'
      );
    }
  } else {
    log.warn('[line] accounts: Firebase is not configured. Using MEMORY: accounts are lost on restart.');
  }
  return createMemoryUserStore();
}

module.exports = {
  NAME_RE,
  key,
  hashPassword,
  verifyPassword,
  createTokens,
  createLimiter,
  createMemoryUserStore,
  createFirestoreUserStore,
  chooseUserStore,
};
