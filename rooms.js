/**
 * Closes LiveKit rooms that should no longer exist.
 *
 * LiveKit bills per participant per minute for as long as someone is connected. A phone that loses its
 * network, or a browser tab that is frozen, can stay in a room long after the call is over. Two things
 * stop that from costing minutes:
 *   1. a few seconds after a call ends, its room is closed (everyone in it is disconnected);
 *   2. every minute, any room that does not belong to a call the server knows about is closed.
 * Only rooms named "call-<id>" are ever closed. Anything else is reported once and left alone.
 */
function createRoomJanitor({
  client,
  isLive, // (callId) => true while the server still has that call
  closeDelayMs = 3000,
  sweepMs = 60000,
  firstSweepMs = 30000,
  log = console,
}) {
  const timers = new Set();
  let interval = null;
  let failing = false;
  const reported = new Set();

  async function close(name) {
    try {
      await client.deleteRoom(name);
      return true;
    } catch {
      return false; // already gone, which is fine
    }
  }

  function later(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    if (t.unref) t.unref();
    timers.add(t);
  }

  /** Called when a call ends. The short delay lets both phones hang up on their own first. */
  function closeSoon(callId) {
    later(() => void close(`call-${callId}`), closeDelayMs);
  }

  /** Closes every leftover call room. Returns how many it closed. */
  async function sweep() {
    let rooms;
    try {
      rooms = await client.listRooms();
      if (failing) log.log('[line] LiveKit room check is working again');
      failing = false;
    } catch (err) {
      if (!failing) log.warn(`[line] could not check LiveKit rooms (${err && err.message}); will keep trying`);
      failing = true;
      return 0;
    }
    let closed = 0;
    for (const room of rooms) {
      const name = String(room.name || '');
      if (!name.startsWith('call-')) {
        if (!reported.has(name)) {
          reported.add(name);
          log.warn(`[line] LiveKit room "${name}" is not a Line call, so it was left alone (${room.numParticipants || 0} connected)`);
        }
        continue;
      }
      if (isLive(name.slice('call-'.length))) continue;
      if (await close(name)) {
        closed++;
        log.log(`[line] closed leftover room ${name} (${room.numParticipants || 0} were still connected)`);
      }
    }
    return closed;
  }

  function start() {
    if (interval) return;
    later(() => void sweep(), firstSweepMs);
    interval = setInterval(() => void sweep(), sweepMs);
    if (interval.unref) interval.unref();
  }

  function stop() {
    if (interval) clearInterval(interval);
    interval = null;
    for (const t of timers) clearTimeout(t);
    timers.clear();
  }

  return { closeSoon, sweep, start, stop };
}

module.exports = { createRoomJanitor };
