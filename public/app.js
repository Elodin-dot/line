/* Line V1: ringing + accept/decline (Socket.IO) and audio (LiveKit) */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const screens = {
    login: $('screen-login'),
    contacts: $('screen-contacts'),
    incoming: $('screen-incoming'),
    call: $('screen-call'),
  };

  const state = {
    people: [],
    me: null,
    passcode: '',
    socket: null,
    online: new Set(),
    // Call state. phase: idle | ringing-out | ringing-in | connecting | connected
    phase: 'idle',
    callId: null,
    peer: null,
    room: null,
    timerId: null,
    startedAt: null,
    noticeTimer: null,
  };

  function show(name) {
    Object.entries(screens).forEach(([key, el]) =>
      el.classList.toggle('active', key === name)
    );
  }

  /* ---------- Sounds (made with the browser, no audio files) ---------- */
  const tone = { ctx: null, timer: null };

  function audioContext() {
    if (!tone.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) tone.ctx = new AC();
    }
    if (tone.ctx && tone.ctx.state === 'suspended') tone.ctx.resume();
    return tone.ctx;
  }

  function beep(freqs, seconds, volume, delay) {
    const ctx = audioContext();
    if (!ctx) return;
    const start = ctx.currentTime + (delay || 0);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(volume, start + 0.03);
    gain.gain.setValueAtTime(volume, start + seconds - 0.05);
    gain.gain.linearRampToValueAtTime(0, start + seconds);
    gain.connect(ctx.destination);
    freqs.forEach((f) => {
      const osc = ctx.createOscillator();
      osc.frequency.value = f;
      osc.connect(gain);
      osc.start(start);
      osc.stop(start + seconds);
    });
  }

  function startTone(kind) {
    stopTone();
    const play =
      kind === 'incoming'
        ? () => {
            beep([880, 660], 0.35, 0.12, 0);
            beep([880, 660], 0.35, 0.12, 0.5);
            if (navigator.vibrate) navigator.vibrate([350, 150, 350]);
          }
        : () => beep([440, 480], 1.2, 0.05, 0); // what the caller hears while waiting
    play();
    tone.timer = setInterval(play, kind === 'incoming' ? 2200 : 3000);
  }

  function stopTone() {
    clearInterval(tone.timer);
    tone.timer = null;
    if (navigator.vibrate) navigator.vibrate(0);
  }

  /* ---------- Small helpers ---------- */
  function makeRow(name, tagText, isOnline) {
    const btn = document.createElement('button');
    btn.className = 'row ' + (isOnline ? 'online' : 'offline');
    btn.type = 'button';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.textContent = name[0].toUpperCase();
    const label = document.createElement('span');
    label.textContent = name;
    btn.append(dot, label);
    if (tagText) {
      const tag = document.createElement('span');
      tag.className = 'call-icon';
      tag.textContent = tagText;
      btn.append(tag);
    }
    return btn;
  }

  function showNotice(text) {
    const el = $('contacts-notice');
    el.textContent = text || '';
    clearTimeout(state.noticeTimer);
    if (text) state.noticeTimer = setTimeout(() => { el.textContent = ''; }, 6000);
  }

  function setConnected(isConnected, text) {
    $('conn-status').hidden = isConnected;
    $('conn-status').textContent = text || 'Connecting…';
  }

  async function ensureMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showNotice('Microphone is not available. Open the app over HTTPS (or localhost).');
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      return true;
    } catch (e) {
      showNotice('Microphone permission was blocked. Allow it in the browser and try again.');
      return false;
    }
  }

  /* ---------- Login ---------- */
  async function initLogin() {
    try {
      const res = await fetch('/api/config');
      const cfg = await res.json();
      state.people = cfg.people || [];
      $('passcode-wrap').hidden = !cfg.passcodeRequired;
    } catch (e) {
      $('login-error').textContent = 'Cannot reach the server.';
      return;
    }

    const list = $('identity-list');
    list.textContent = '';
    state.people.forEach((name) => {
      const row = makeRow(name, '', true);
      row.addEventListener('click', () => {
        const code = $('passcode').value;
        if (!$('passcode-wrap').hidden && !code) {
          $('login-error').textContent = 'Enter the passcode first.';
          $('passcode').focus();
          return;
        }
        audioContext(); // this click lets the browser play ringtones later
        $('login-error').textContent = '';
        state.me = name;
        state.passcode = code;
        if (connectSocket()) {
          renderContacts();
          show('contacts');
        }
      });
      list.append(row);
    });
  }

  function logout(message) {
    if (state.phase !== 'idle') leaveCall({ notify: true });
    if (state.socket) {
      const s = state.socket;
      state.socket = null;
      s.disconnect();
    }
    state.me = null;
    state.online = new Set();
    $('login-error').textContent = message || '';
    show('login');
  }

  $('switch-btn').addEventListener('click', () => logout(''));

  /* ---------- Contacts ---------- */
  function renderContacts() {
    $('me-name').textContent = state.me;
    $('contacts-error').textContent = '';
    const list = $('contact-list');
    list.textContent = '';
    state.people
      .filter((n) => n !== state.me)
      .forEach((name) => {
        const isOnline = state.online.has(name);
        const row = makeRow(name, isOnline ? 'Call' : 'Offline', isOnline);
        row.addEventListener('click', () => invite(name));
        list.append(row);
      });
  }

  /* ---------- Connection to the server ---------- */
  function connectSocket() {
    if (typeof window.io !== 'function') {
      $('login-error').textContent = 'Could not load the connection library. Refresh the page.';
      return false;
    }
    const socket = window.io({ auth: { identity: state.me, passcode: state.passcode } });
    state.socket = socket;
    setConnected(false);

    socket.on('connect', () => setConnected(true));

    socket.on('disconnect', () => {
      if (state.socket !== socket) return;
      setConnected(false, 'Connection lost. Reconnecting…');
      state.online = new Set();
      if (state.phase !== 'idle') leaveCall({ notify: false, message: 'Connection lost.' });
      else renderContacts();
    });

    socket.on('connect_error', (err) => {
      if (state.socket !== socket) return;
      if (err.message === 'wrong passcode') logout('Wrong passcode.');
      else if (err.message === 'unknown user') logout('That name is not allowed.');
      else setConnected(false, 'Cannot reach the server. Retrying…');
    });

    socket.on('session:replaced', () => {
      if (state.socket !== socket) return;
      logout('You signed in somewhere else, so this page was signed out.');
    });

    socket.on('presence', (data) => {
      state.online = new Set(data.online || []);
      if (screens.contacts.classList.contains('active')) renderContacts();
    });

    socket.on('call:ringing', (data) => {
      if (state.phase !== 'ringing-out') return;
      state.callId = data.id;
      $('end-btn').disabled = false;
    });

    socket.on('call:unavailable', (data) => {
      if (state.phase !== 'ringing-out') return;
      const who = data.to || 'That person';
      const reasons = {
        offline: `${who} is offline.`,
        busy: `${who} is on another call.`,
        'you-busy': 'You are already in a call.',
        invalid: 'That call could not be placed.',
      };
      leaveCall({ notify: false, message: reasons[data.reason] || 'Call could not be placed.' });
    });

    socket.on('call:incoming', (data) => {
      if (state.phase !== 'idle') return;
      state.phase = 'ringing-in';
      state.callId = data.id;
      state.peer = data.from;
      $('in-name').textContent = data.from;
      $('in-letter').textContent = data.from[0].toUpperCase();
      document.title = `Incoming call from ${data.from}`;
      show('incoming');
      startTone('incoming');
      keepScreenOn();
    });

    socket.on('call:accepted', (data) => {
      if (data.id !== state.callId) return;
      stopTone();
      state.phase = 'connecting';
      setupCallScreen(state.peer, 'Connecting…', false);
      joinRoom();
    });

    socket.on('call:declined', (data) => {
      if (data.id !== state.callId) return;
      leaveCall({ notify: false, message: `${state.peer} declined the call.` });
    });

    socket.on('call:cancelled', (data) => {
      if (data.id !== state.callId) return;
      leaveCall({ notify: false, message: `Missed call from ${state.peer}.` });
    });

    socket.on('call:missed', (data) => {
      if (data.id !== state.callId) return;
      leaveCall({
        notify: false,
        message:
          data.role === 'caller' ? `${state.peer} did not answer.` : `Missed call from ${state.peer}.`,
      });
    });

    socket.on('call:ended', (data) => {
      if (data.id !== state.callId) return;
      leaveCall({ notify: false, message: 'Call ended.' });
    });

    return true;
  }

  /* ---------- Starting and answering ---------- */
  function setStatus(text) { $('call-status').textContent = text; }
  function setCallError(text) { $('call-error').textContent = text || ''; }

  function setupCallScreen(peer, status, ringing) {
    $('peer-name').textContent = peer;
    $('avatar-letter').textContent = peer[0].toUpperCase();
    $('avatar').classList.toggle('ringing', ringing);
    setStatus(status);
    setCallError('');
    stopTimer();
    const mute = $('mute-btn');
    mute.hidden = true;
    mute.setAttribute('aria-pressed', 'false');
    mute.querySelector('.label').textContent = 'Mute';
    $('end-btn').querySelector('.label').textContent = ringing ? 'Cancel' : 'End';
    show('call');
  }

  async function invite(peer) {
    if (state.phase !== 'idle') return;
    if (!state.socket || !state.socket.connected) {
      showNotice('Not connected to the server yet. Wait a moment and try again.');
      return;
    }
    if (!window.LivekitClient) {
      showNotice('Call library failed to load. Check your internet and refresh.');
      return;
    }
    audioContext();
    if (!(await ensureMic())) return;
    if (state.phase !== 'idle') return;

    state.phase = 'ringing-out';
    state.callId = null;
    state.peer = peer;
    setupCallScreen(peer, 'Calling…', true);
    $('end-btn').disabled = true; // enabled once the server confirms it is ringing
    startTone('ringback');
    keepScreenOn();
    state.socket.emit('call:invite', { to: peer });
  }

  $('accept-btn').addEventListener('click', async () => {
    if (state.phase !== 'ringing-in') return;
    const id = state.callId;
    stopTone();
    if (!window.LivekitClient) {
      leaveCall({ notify: true, message: 'Call library failed to load, so the call was declined.' });
      return;
    }
    const micOk = await ensureMic();
    // The caller may have hung up while the permission box was open.
    if (state.phase !== 'ringing-in' || state.callId !== id) return;
    if (!micOk) {
      leaveCall({ notify: true, message: 'Microphone is blocked, so the call was declined.' });
      return;
    }
    state.phase = 'connecting';
    setupCallScreen(state.peer, 'Connecting…', false);
    state.socket.emit('call:accept', { id });
  });

  $('decline-btn').addEventListener('click', () => {
    if (state.phase === 'ringing-in') leaveCall({ notify: true });
  });

  $('end-btn').addEventListener('click', () => leaveCall({ notify: true }));

  /* ---------- The audio call ---------- */
  function formatTime(totalSeconds) {
    const m = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
    const s = String(totalSeconds % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  function startTimer() {
    if (state.timerId) return;
    state.startedAt = Date.now();
    $('call-timer').hidden = false;
    $('call-timer').textContent = '00:00';
    state.timerId = setInterval(() => {
      $('call-timer').textContent = formatTime(Math.floor((Date.now() - state.startedAt) / 1000));
    }, 500);
  }

  function stopTimer() {
    clearInterval(state.timerId);
    state.timerId = null;
    $('call-timer').hidden = true;
  }

  function peerConnected() {
    state.phase = 'connected';
    $('avatar').classList.remove('ringing');
    $('mute-btn').hidden = false;
    $('end-btn').querySelector('.label').textContent = 'End';
    setStatus('Connected');
    startTimer();
  }

  async function fetchToken() {
    const url =
      `/api/token?callId=${encodeURIComponent(state.callId)}` +
      `&identity=${encodeURIComponent(state.me)}`;
    const headers = state.passcode ? { 'x-passcode': state.passcode } : {};
    const res = await fetch(url, { headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not start the call');
    return data;
  }

  async function joinRoom() {
    const lk = window.LivekitClient;
    const callId = state.callId;
    try {
      const { token, url } = await fetchToken();
      if (state.callId !== callId) return; // call ended while we were waiting

      const room = new lk.Room({ adaptiveStream: true, dynacast: true });
      state.room = room;

      room.on(lk.RoomEvent.TrackSubscribed, (track) => {
        if (track.kind === lk.Track.Kind.Audio) $('audio-sink').append(track.attach());
      });
      room.on(lk.RoomEvent.TrackUnsubscribed, (track) => {
        track.detach().forEach((el) => el.remove());
      });
      room.on(lk.RoomEvent.ParticipantConnected, () => {
        if (state.room === room) peerConnected();
      });
      room.on(lk.RoomEvent.ParticipantDisconnected, () => {
        if (state.room === room) leaveCall({ notify: true, message: 'Call ended.' });
      });
      room.on(lk.RoomEvent.Disconnected, () => {
        // While still connecting, the catch block below reports the real error.
        if (state.room === room && state.phase === 'connected') {
          leaveCall({ notify: true, message: 'Call disconnected.' });
        }
      });

      await room.connect(url, token);
      if (state.room !== room) { room.disconnect(); return; }
      await room.localParticipant.setMicrophoneEnabled(true);
      if (state.room === room && room.remoteParticipants.size > 0) peerConnected();
    } catch (err) {
      console.error(err);
      if (state.callId !== callId) return;
      leaveCall({ notify: true, message: err.message || 'Could not connect the call.' });
    }
  }

  $('mute-btn').addEventListener('click', async () => {
    const room = state.room;
    if (!room) return;
    const btn = $('mute-btn');
    const muting = btn.getAttribute('aria-pressed') !== 'true';
    try {
      await room.localParticipant.setMicrophoneEnabled(!muting);
      btn.setAttribute('aria-pressed', String(muting));
      btn.querySelector('.label').textContent = muting ? 'Unmute' : 'Mute';
    } catch (e) {
      setCallError('Could not change the microphone.');
    }
  });

  /* ---------- Keeping the screen on during a call ---------- */
  // When the screen turns off, Android Chrome stops sending your microphone.
  // The Wake Lock keeps the screen on while a call rings or runs.
  // (Pressing the power button still locks the phone: that needs the native app.)
  const wake = { lock: null };

  async function keepScreenOn() {
    if (wake.lock || !('wakeLock' in navigator)) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (state.phase === 'idle') { lock.release().catch(() => {}); return; }
      wake.lock = lock;
      lock.addEventListener('release', () => {
        if (wake.lock === lock) wake.lock = null;
      });
    } catch (e) {
      // Not supported or refused (for example battery saver). The call still works.
    }
  }

  function releaseScreen() {
    const lock = wake.lock;
    wake.lock = null;
    if (lock) lock.release().catch(() => {});
  }

  /* ---------- Coming back to the page or changing network ---------- */
  function reconnectIfNeeded() {
    const s = state.socket;
    if (s && !s.connected) s.connect();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    reconnectIfNeeded();
    // The browser drops the wake lock whenever the page is hidden.
    if (state.phase !== 'idle') keepScreenOn();
  });
  window.addEventListener('online', reconnectIfNeeded);

  /* ---------- Leaving a call (any reason) ---------- */
  async function leaveCall({ notify, message }) {
    if (state.phase === 'idle') return;
    const { callId, phase, room } = state;

    // Reset first, so events that arrive while we shut down are ignored.
    state.phase = 'idle';
    state.callId = null;
    state.peer = null;
    state.room = null;

    stopTone();
    stopTimer();
    document.title = 'Line';
    releaseScreen();
    $('avatar').classList.remove('ringing');
    $('audio-sink').textContent = '';

    if (notify && callId && state.socket) {
      const event =
        phase === 'ringing-out' ? 'call:cancel' : phase === 'ringing-in' ? 'call:decline' : 'call:end';
      state.socket.emit(event, { id: callId });
    }

    renderContacts();
    show('contacts');
    showNotice(message || '');

    if (room) {
      try { await room.disconnect(); } catch (e) { /* already gone */ }
    }
  }

  window.addEventListener('beforeunload', () => {
    if (state.room) state.room.disconnect();
  });

  initLogin();
})();
