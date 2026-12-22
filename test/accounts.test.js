// Run with: npm test
// Passwords, sign-in tokens, the rate limiter and the account stores. Firestore is faked.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  hashPassword,
  verifyPassword,
  createTokens,
  tokenIsCurrent,
  createLimiter,
  createMemoryUserStore,
  createFirestoreUserStore,
  chooseUserStore,
} = require('../accounts');

test('passwords: right one verifies, wrong one does not, hashes differ per user', async () => {
  const a = await hashPassword('correct horse');
  const b = await hashPassword('correct horse');
  assert.notEqual(a.hash, b.hash, 'each password gets its own salt');
  assert.equal(await verifyPassword('correct horse', a), true);
  assert.equal(await verifyPassword('correct horsf', a), false);
  assert.equal(await verifyPassword('', a), false);
});

test('tokens: valid, tampered, wrong secret and expired', () => {
  const t = createTokens('secret-one', 1000);
  const tok = t.sign('Daniel', 5000);
  assert.equal(t.verify(tok, 5500), 'Daniel');
  assert.equal(t.verify(tok, 6001), null, 'expired');
  assert.equal(createTokens('secret-two').verify(tok, 5500), null, 'wrong secret');
  const [v, body, sig] = tok.split('.');
  const forged = Buffer.from(JSON.stringify({ u: 'Moses', exp: 9e15 })).toString('base64url');
  assert.equal(t.verify(`${v}.${forged}.${sig}`, 5500), null, 'body changed');
  for (const junk of ['', 'a.b', 'l1..', null, undefined, 'l1.x.y.z']) assert.equal(t.verify(junk), null);
});

test('limiter allows a few tries per window, then blocks, then recovers', () => {
  const l = createLimiter({ max: 2, windowMs: 1000 });
  assert.equal(l.take('ip', 0), true);
  assert.equal(l.take('ip', 10), true);
  assert.equal(l.take('ip', 20), false);
  assert.equal(l.take('other', 20), true);
  assert.equal(l.take('ip', 1500), true);
});

async function storeBehaviour(store) {
  assert.equal(await store.create({ username: 'Dan', salt: 's', hash: 'h', contacts: [], createdAt: 1 }), true);
  assert.equal(await store.create({ username: 'DAN', salt: 's', hash: 'h', contacts: [] }), false, 'names are unique ignoring case');
  assert.equal((await store.get('dan')).username, 'Dan');
  assert.equal(await store.get('nobody'), null);
  await store.create({ username: 'Danielle', salt: 's', hash: 'h', contacts: [] });
  await store.create({ username: 'Eve', salt: 's', hash: 'h', contacts: [] });
  assert.deepEqual(await store.search('dan'), ['Dan', 'Danielle']);
  assert.deepEqual(await store.search('ev'), ['Eve']);

  await store.addContact('Dan', 'Eve');
  await store.addContact('Dan', 'Eve');
  assert.deepEqual((await store.get('Dan')).contacts, ['Eve']);
  await store.removeContact('Dan', 'Eve');
  assert.deepEqual((await store.get('Dan')).contacts, []);

  assert.deepEqual((await store.get('Dan')).blocked, [], 'nobody is blocked to start with');
  await store.block('Dan', 'Eve');
  await store.block('Dan', 'Eve');
  assert.deepEqual((await store.get('Dan')).blocked, ['Eve']);
  assert.deepEqual((await store.get('Eve')).blocked, [], 'blocking is one way');
  await store.unblock('Dan', 'eve'.replace('e', 'E'));
  assert.deepEqual((await store.get('Dan')).blocked, []);

  await store.addHistory('Dan', { id: 'a', peer: 'Eve', direction: 'out', outcome: 'answered', at: 100, duration: 5 });
  await store.addHistory('Dan', { id: 'b', peer: 'Eve', direction: 'in', outcome: 'missed', at: 200, duration: 0 });
  assert.deepEqual((await store.history('Dan')).map((c) => c.id), ['b', 'a'], 'newest first');
  assert.deepEqual(await store.history('Eve'), []);
}

test('memory store behaves', async () => {
  await storeBehaviour(createMemoryUserStore());
});

// A tiny fake of the parts of Firestore the store uses.
function fakeFirestore() {
  const docs = new Map(); // path -> data
  const FieldValue = {
    arrayUnion: (v) => ({ op: 'union', v }),
    arrayRemove: (v) => ({ op: 'remove', v }),
  };
  const apply = (cur, obj) => {
    const next = { ...cur };
    for (const [k, v] of Object.entries(obj)) {
      if (v && v.op) {
        const set = new Set(next[k] || []);
        if (v.op === 'union') set.add(v.v);
        else set.delete(v.v);
        next[k] = [...set];
      } else next[k] = v;
    }
    return next;
  };
  function docRef(path) {
    return {
      async get() {
        return { exists: docs.has(path), data: () => docs.get(path), ref: docRef(path) };
      },
      async create(obj) {
        if (docs.has(path)) throw Object.assign(new Error('ALREADY_EXISTS: Document already exists'), { code: 6 });
        docs.set(path, apply({}, obj));
      },
      async set(obj, opts) {
        docs.set(path, apply(opts && opts.merge ? docs.get(path) || {} : {}, obj));
      },
      async delete() {
        docs.delete(path);
      },
      collection: (name) => collection(`${path}/${name}`),
    };
  }
  function collection(prefix) {
    const query = (filters = [], order = null, max = Infinity) => ({
      where: (f, op, v) => query([...filters, [f, op, v]], order, max),
      orderBy: (f, dir) => query(filters, [f, dir], max),
      limit: (n) => query(filters, order, n),
      async get() {
        let rows = [...docs.entries()]
          .filter(([path]) => path.startsWith(prefix + '/') && !path.slice(prefix.length + 1).includes('/'))
          .map(([path, d]) => ({ path, d }));
        for (const [f, op, v] of filters) {
          rows = rows.filter(({ d }) =>
            op === '>=' ? d[f] >= v : op === '<' ? d[f] < v : op === 'array-contains' ? (d[f] || []).includes(v) : false
          );
        }
        if (order) rows.sort((a, b) => (order[1] === 'desc' ? b.d[order[0]] - a.d[order[0]] : a.d[order[0]] - b.d[order[0]]));
        const picked = rows.slice(0, max);
        return { empty: picked.length === 0, docs: picked.map(({ path, d }) => ({ data: () => d, ref: docRef(path) })) };
      },
    });
    return { ...query(), doc: (id) => docRef(`${prefix}/${id}`) };
  }
  const batch = () => {
    const ops = [];
    return { delete: (ref) => ops.push(() => ref.delete()), commit: async () => { for (const op of ops) await op(); } };
  };
  return { db: { collection: (n) => collection(n), batch }, FieldValue };
}

test('Firestore store behaves the same as the memory store', async () => {
  const { db, FieldValue } = fakeFirestore();
  await storeBehaviour(createFirestoreUserStore(db, FieldValue));
});

test('the account store falls back to memory, with a warning, when Firestore is unusable', async () => {
  const warnings = [];
  const log = { warn: (m) => warnings.push(m) };
  const broken = { db: { collection: () => ({ limit: () => ({ get: async () => { throw new Error('NOT_FOUND: database missing'); } }) }) }, FieldValue: {} };
  const store = await chooseUserStore(broken, log);
  assert.equal(store.kind, 'memory');
  assert.match(warnings.join(' '), /lost whenever the server restarts/);
  assert.equal((await chooseUserStore(fakeFirestore(), log)).kind, 'firestore');
  assert.equal((await chooseUserStore(null, log)).kind, 'memory');
});


async function removalBehaviour(store) {
  const mk = (username) => store.create({ username, salt: 's', hash: 'h', contacts: [], createdAt: 1 });
  await mk('Dan');
  await mk('Eve');
  await mk('Fay');
  await store.addContact('Eve', 'Dan');
  await store.addContact('Eve', 'Fay');
  await store.block('Fay', 'Dan');
  await store.addHistory('Dan', { id: 'a', peer: 'Eve', direction: 'out', outcome: 'answered', at: 100, duration: 5 });
  await store.addHistory('Eve', { id: 'b', peer: 'Dan', direction: 'in', outcome: 'answered', at: 100, duration: 5 });

  await store.remove('dan'); // any letter case
  assert.equal(await store.get('Dan'), null, 'the account is gone');
  assert.deepEqual(await store.history('Dan'), [], 'so is the call list');
  assert.deepEqual((await store.get('Eve')).contacts, ['Fay'], 'removed from other contact lists');
  assert.deepEqual((await store.get('Fay')).blocked, [], 'and from blocked lists');
  assert.equal((await store.history('Eve')).length, 1, "other people's own call lists are kept");
  assert.equal(await store.create({ username: 'Dan', salt: 'x', hash: 'y', contacts: [], createdAt: 2 }), true, 'the name is free again');
  await store.remove('Nobody'); // removing a missing account is harmless
}

test('memory store removes an account and its traces', async () => {
  await removalBehaviour(createMemoryUserStore());
});

test('Firestore store removes an account and its traces', async () => {
  const { db, FieldValue } = fakeFirestore();
  await removalBehaviour(createFirestoreUserStore(db, FieldValue));
});

test('tokens carry when they were issued, and only count for the account they were issued to', () => {
  const t = createTokens('secret-one', 10_000);
  const parsed = t.parse(t.sign('Dan', 5000), 6000);
  assert.deepEqual(parsed, { u: 'Dan', iat: 5000 });
  assert.equal(t.parse(t.sign('Dan', 5000), 16_000), null, 'expired');
  assert.equal(tokenIsCurrent({ createdAt: 4000 }, 5000), true);
  assert.equal(tokenIsCurrent({ createdAt: 6000 }, 5000), false, 'issued before the account existed');
  assert.equal(tokenIsCurrent({ createdAt: 6000 }, 0), true, 'older tokens keep working for accounts that existed before the update');
  const later = Date.UTC(2027, 0, 1);
  assert.equal(tokenIsCurrent({ createdAt: later }, 0), false, 'an old-style token never opens an account made after the update');
  assert.equal(tokenIsCurrent({ createdAt: later }, later - 1), false);
  assert.equal(tokenIsCurrent({ createdAt: later }, later), true);
  assert.equal(tokenIsCurrent({}, 0), true, 'accounts without a creation time keep working');
  assert.equal(tokenIsCurrent(null, 5000), false);
});
