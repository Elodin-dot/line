const test = require('node:test');
const assert = require('node:assert/strict');
const { createRoomJanitor } = require('../rooms');

function fake(rooms, { failList = false, failDelete = new Set() } = {}) {
  const deleted = [];
  return {
    deleted,
    client: {
      async listRooms() {
        if (failList) throw new Error('network down');
        return rooms;
      },
      async deleteRoom(name) {
        if (failDelete.has(name)) throw new Error('not found');
        deleted.push(name);
      },
    },
  };
}
const quiet = () => {
  const lines = [];
  return { lines, log: { log: (m) => lines.push(m), warn: (m) => lines.push(m) } };
};

test('a sweep closes call rooms that no live call owns, and keeps the ones that are live', async () => {
  const f = fake([
    { name: 'call-live1', numParticipants: 2 },
    { name: 'call-old1', numParticipants: 1 },
    { name: 'call-old2', numParticipants: 0 },
  ]);
  const { log, lines } = quiet();
  const j = createRoomJanitor({ client: f.client, isLive: (id) => id === 'live1', log });
  assert.equal(await j.sweep(), 2);
  assert.deepEqual(f.deleted, ['call-old1', 'call-old2']);
  assert.match(lines[0], /closed leftover room call-old1 \(1 were still connected\)/);
});

test('rooms that are not Line calls are never closed, and are reported only once', async () => {
  const f = fake([{ name: 'daniel__moses', numParticipants: 1 }, { name: 'other-app', numParticipants: 3 }]);
  const { log, lines } = quiet();
  const j = createRoomJanitor({ client: f.client, isLive: () => false, log });
  assert.equal(await j.sweep(), 0);
  assert.equal(await j.sweep(), 0);
  assert.deepEqual(f.deleted, []);
  assert.equal(lines.length, 2, 'one line per room, not one per sweep');
  assert.match(lines[0], /daniel__moses.*left alone \(1 connected\)/);
});

test('a room that is already gone does not stop the sweep or count as closed', async () => {
  const f = fake([{ name: 'call-a' }, { name: 'call-b' }], { failDelete: new Set(['call-a']) });
  const j = createRoomJanitor({ client: f.client, isLive: () => false, log: quiet().log });
  assert.equal(await j.sweep(), 1);
  assert.deepEqual(f.deleted, ['call-b']);
});

test('if LiveKit cannot be reached the sweep says so once, then says when it works again', async () => {
  const { log, lines } = quiet();
  const down = fake([], { failList: true });
  const j = createRoomJanitor({ client: down.client, isLive: () => false, log });
  assert.equal(await j.sweep(), 0);
  assert.equal(await j.sweep(), 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /could not check LiveKit rooms \(network down\)/);

  const up = fake([]);
  const j2 = createRoomJanitor({ client: up.client, isLive: () => false, log });
  await j2.sweep();
  // (a separate janitor starts with no memory of a failure, so it stays quiet)
  assert.equal(lines.length, 1);

  // Same janitor: failure, then recovery.
  let failing = true;
  const flip = { listRooms: async () => { if (failing) throw new Error('x'); return []; }, deleteRoom: async () => {} };
  const q = quiet();
  const j3 = createRoomJanitor({ client: flip, isLive: () => false, log: q.log });
  await j3.sweep();
  failing = false;
  await j3.sweep();
  assert.equal(q.lines.length, 2);
  assert.match(q.lines[1], /working again/);
});

test('closeSoon closes that call room after a short delay, and stop() cancels pending closes', async () => {
  const f = fake([]);
  const j = createRoomJanitor({ client: f.client, isLive: () => false, closeDelayMs: 40, log: quiet().log });
  j.closeSoon('abc');
  assert.deepEqual(f.deleted, [], 'not yet: both phones get time to hang up first');
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(f.deleted, ['call-abc']);

  j.closeSoon('later');
  j.stop();
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(f.deleted, ['call-abc']);
});

test('start() sweeps on a schedule', async () => {
  const f = fake([{ name: 'call-stale' }]);
  const j = createRoomJanitor({ client: f.client, isLive: () => false, firstSweepMs: 30, sweepMs: 1000, log: quiet().log });
  j.start();
  await new Promise((r) => setTimeout(r, 150));
  j.stop();
  assert.deepEqual(f.deleted, ['call-stale']);
});
