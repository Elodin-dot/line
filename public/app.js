/* Line: accounts, contacts, ringing + accept/decline (Socket.IO) and audio (LiveKit) */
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
    me: null,
    token: '',
    contacts: [],
    blocked: [],
    mode: 'login', // login | signup
    inviteRequired: false,
    socket: null,
    online: new Set(),
    reachable: new Set(),
    tab: 'contacts', // contacts | add | history | blocked
    pendingAdd: null, // a friend's name from an invite link, asked about after sign-in
    // Signal bar inputs
    rtt: null,
    pingFailed: false,
    quality: null,
    pingTimer: null,
    dropTimer: null,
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

  /* ---------- Talking to the server (signed in) ---------- */
  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: Object.assign(
        { 'content-type': 'application/json' },
        state.token ? { authorization: 'Bearer ' + state.token } : {}
      ),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && state.token) logout('Please sign in again.');
    return { ok: res.ok, status: res.status, data };
  }

  const SESSION_KEY = 'line.session';
  function saveSession(username, token) {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify({ username, token })); } catch (e) { /* private mode */ }
  }
  function loadSession() {
    try {
      const v = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      return v && typeof v.token === 'string' && typeof v.username === 'string' ? v : null;
    } catch (e) { return null; }
  }
  function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
  }

  /* ---------- Sign in / create account ---------- */
  function setMode(mode) {
    state.mode = mode;
    const signup = mode === 'signup';
    $('auth-title').textContent = signup ? 'Create your account' : 'Sign in';
    $('auth-submit').textContent = signup ? 'Create account' : 'Sign in';
    $('auth-toggle').textContent = signup ? 'I already have an account' : 'New here? Create an account';
    $('invite-wrap').hidden = !(signup && state.inviteRequired);
    $('password').autocomplete = signup ? 'new-password' : 'current-password';
    $('login-error').textContent = '';
  }

  async function initLogin() {
    try {
      const res = await fetch('/api/config');
      const cfg = await res.json();
      state.inviteRequired = !!cfg.inviteRequired;
    } catch (e) {
      $('login-error').textContent = 'Cannot reach the server.';
    }
    setMode('login');

    // Signed in before on this browser? Go straight in.
    const saved = loadSession();
    if (saved) startSession(saved.username, saved.token);
  }

  $('auth-toggle').addEventListener('click', () => setMode(state.mode === 'signup' ? 'login' : 'signup'));

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('username').value.trim();
    const password = $('password').value;
    if (!username || !password) {
      $('login-error').textContent = 'Enter your username and password.';
      return;
    }
    audioContext(); // this click lets the browser play ringtones later
    $('auth-submit').disabled = true;
    $('login-error').textContent = '';
    try {
      const { ok, data } = await api('POST', state.mode === 'signup' ? '/api/signup' : '/api/login', {
        username,
        password,
        invite: $('invite').value.trim(),
      });
      if (!ok) {
        $('login-error').textContent = data.error || 'Could not sign in.';
        return;
      }
      $('password').value = '';
      saveSession(data.username, data.token);
      startSession(data.username, data.token);
    } catch (err) {
      $('login-error').textContent = 'Cannot reach the server.';
    } finally {
      $('auth-submit').disabled = false;
    }
  });

  // A friend's link (/u/<name>) sends people here as /?add=<name>. Read it once, then clean the address.
  (function readInvite() {
    try {
      const name = new URLSearchParams(location.search).get('add');
      if (name && /^[A-Za-z0-9_-]{3,24}$/.test(name)) state.pendingAdd = name;
      if (name !== null) history.replaceState(null, '', location.pathname);
    } catch { /* the address is left as it is */ }
  })();

  function hideInvite() {
    state.pendingAdd = null;
    $('invite-bar').hidden = true;
  }

  function showInvite() {
    const name = state.pendingAdd;
    if (!name) return;
    const text = $('invite-text');
    const addBtn = $('invite-add');
    addBtn.hidden = false;
    $('invite-skip').textContent = 'Not now';
    if (name.toLowerCase() === String(state.me || '').toLowerCase()) {
      text.textContent = 'That is your own link. Send it to a friend.';
      addBtn.hidden = true;
      $('invite-skip').textContent = 'Done';
    } else if (state.contacts.some((c) => String(c.username || c).toLowerCase() === name.toLowerCase())) {
      text.textContent = name + ' is already in your contacts.';
      addBtn.hidden = true;
      $('invite-skip').textContent = 'Done';
    } else {
      text.textContent = 'Add ' + name + ' to your contacts?';
    }
    $('invite-bar').hidden = false;
  }

  $('invite-add').addEventListener('click', async () => {
    const name = state.pendingAdd;
    if (!name) return;
    const { ok, data } = await api('POST', '/api/contacts', { username: name });
    if (ok) {
      state.contacts = data.contacts || [];
      renderContacts();
      hideInvite();
      showNotice(name + ' is added.');
    } else {
      $('invite-text').textContent = data.error || 'Could not add that person.';
      $('invite-add').hidden = true;
      $('invite-skip').textContent = 'Done';
    }
  });
  $('invite-skip').addEventListener('click', hideInvite);

  // Your own link, for friends who are on a computer or want to paste it somewhere.
  function renderMyLink() {
    const link = location.origin + '/u/' + encodeURIComponent(state.me || '');
    $('my-link').value = link;
    drawQr($('my-qr'), link);
  }

  // Night green squares on ivory, with the empty border scanners need. If the QR library did not
  // load, the code is hidden and the link still works.
  function drawQr(canvas, text) {
    if (typeof qrcode !== 'function') { canvas.hidden = true; return; }
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 4;
    const cell = Math.max(3, Math.floor(220 / (n + quiet * 2)));
    const side = (n + quiet * 2) * cell;
    canvas.width = side;
    canvas.height = side;
    canvas.style.width = side + 'px';
    canvas.style.height = side + 'px';
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#F4F8FB';
    ctx.fillRect(0, 0, side, side);
    ctx.fillStyle = '#0D1424';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
      }
    }
    canvas.hidden = false;
  }
  $('copy-link').addEventListener('click', async () => {
    const field = $('my-link');
    try {
      await navigator.clipboard.writeText(field.value);
      showNotice('Link copied.');
    } catch {
      field.select();
      showNotice('Press Ctrl+C to copy the link.');
    }
  });

  function startSession(username, token) {
    state.me = username;
    state.token = token;
    state.contacts = [];
    state.tab = 'contacts';
    if (connectSocket()) {
      selectTab('contacts');
      renderContacts();
      show('contacts');
      renderMyLink();
      loadContacts().then(showInvite);
    }
  }

  function logout(message) {
    if (state.phase !== 'idle') leaveCall({ notify: true });
    if (state.socket) {
      const s = state.socket;
      state.socket = null;
      s.disconnect();
    }
    clearSession();
    stopPing();
    clearTimeout(state.dropTimer);
    state.rtt = null;
    state.pingFailed = false;
    state.quality = null;
    state.blocked = [];
    renderBlocked();
    renderSignal();
    state.me = null;
    state.token = '';
    state.contacts = [];
    state.online = new Set();
    state.reachable = new Set();
    $('login-error').textContent = message || '';
    show('login');
  }

  $('switch-btn').addEventListener('click', () => logout(''));

  /* ---------- Signal strength ---------- */
  const SIGNAL_LABELS = ['No connection', 'Weak', 'Fair', 'Good', 'Excellent'];
  const QUALITY_LEVEL = { excellent: 4, good: 3, poor: 2, lost: 0 };

  function signalNow() {
    const connected = !!(state.socket && state.socket.connected);
    const inCall = state.phase === 'connecting' || state.phase === 'connected';
    if (inCall && state.quality && state.quality in QUALITY_LEVEL) {
      return { level: QUALITY_LEVEL[state.quality], ms: state.rtt };
    }
    if (!connected) return { level: 0, ms: null };
    if (state.pingFailed) return { level: 1, ms: state.rtt };
    if (state.rtt === null) return { level: 2, ms: null };
    const r = state.rtt;
    return { level: r < 150 ? 4 : r < 300 ? 3 : r < 600 ? 2 : 1, ms: r };
  }

  function renderSignal() {
    const { level, ms } = signalNow();
    const text = SIGNAL_LABELS[level] + (ms !== null && level > 0 ? '  ' + Math.round(ms) + ' ms' : '');
    document.querySelectorAll('[data-signal]').forEach((el) => {
      el.className = el.className.replace(/\blevel-\d\b/g, '').trim() + ' level-' + level;
      el.setAttribute('aria-label', 'Signal strength: ' + SIGNAL_LABELS[level]);
    });
    document.querySelectorAll('[data-signal-text]').forEach((el) => { el.textContent = text; });
  }

  function pingNow() {
    const socket = state.socket;
    if (!socket || !socket.connected) return;
    const t0 = performance.now();
    let done = false;
    const timer = setTimeout(() => {
      if (done || state.socket !== socket) return;
      done = true;
      state.pingFailed = true;
      renderSignal();
    }, 3000);
    socket.emit('net:ping', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (state.socket !== socket) return;
      state.rtt = performance.now() - t0;
      state.pingFailed = false;
      renderSignal();
    });
  }

  function startPing() {
    stopPing();
    state.rtt = null;
    state.pingFailed = false;
    pingNow();
    state.pingTimer = setInterval(pingNow, 4000);
  }

  function stopPing() {
    clearInterval(state.pingTimer);
    state.pingTimer = null;
  }

  /* ---------- Contact menu (remove or block) ---------- */
  function openMenu(name, canRemove) {
    $('menu-title').textContent = name;
    $('menu-remove').hidden = !canRemove;
    $('menu').hidden = false;
    $('menu-cancel').focus();
    const close = () => { $('menu').hidden = true; };
    $('menu-cancel').onclick = close;
    $('menu').onclick = (e) => { if (e.target === $('menu')) close(); };
    $('menu-remove').onclick = () => { close(); removeContact(name); };
    $('menu-block').onclick = () => { close(); blockUser(name); };
  }

  function onHold(el, fn) {
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); fn(); });
    let hold = null;
    el.addEventListener('touchstart', () => { hold = setTimeout(fn, 700); }, { passive: true });
    ['touchend', 'touchmove', 'touchcancel'].forEach((ev) =>
      el.addEventListener(ev, () => clearTimeout(hold), { passive: true }));
  }

  async function blockUser(name) {
    const { ok, data } = await api('POST', '/api/blocks', { username: name });
    if (ok) {
      state.blocked = data.blocked || [];
      state.contacts = data.contacts || [];
      renderContacts();
      renderBlocked();
      showNotice(name + ' is blocked.');
    } else {
      showNotice(data.error || 'Could not block that person.');
    }
  }

  async function unblockUser(name) {
    const { ok, data } = await api('DELETE', '/api/blocks/' + encodeURIComponent(name));
    if (ok) {
      state.blocked = data.blocked || [];
      state.contacts = data.contacts || [];
      renderContacts();
      renderBlocked();
      showNotice(name + ' is unblocked. Add them again to call them.');
    }
  }

  function renderBlocked() {
    // Nobody left to unblock: leave the tab first, then hide it.
    if (state.blocked.length === 0 && state.tab === 'blocked') selectTab('contacts');
    $('tab-blocked').hidden = state.blocked.length === 0;
    const list = $('blocked-list');
    list.textContent = '';
    $('blocked-empty').hidden = state.blocked.length > 0;
    state.blocked.forEach((name) => {
      const row = makeRow(name, 'Unblock', false);
      row.addEventListener('click', () => unblockUser(name));
      list.append(row);
    });
  }

  /* ---------- Contacts, search and history ---------- */
  async function loadContacts() {
    const { ok, data } = await api('GET', '/api/me');
    if (ok) {
      state.contacts = data.contacts || [];
      state.blocked = data.blocked || [];
      renderContacts();
      renderBlocked();
    }
  }

  function renderContacts() {
    $('me-name').textContent = state.me;
    $('contacts-error').textContent = '';
    const list = $('contact-list');
    list.textContent = '';
    $('contacts-empty').hidden = state.contacts.length > 0;
    state.contacts.forEach((name) => {
      const isOnline = state.online.has(name);
      const callable = isOnline || state.reachable.has(name);
      const row = makeRow(name, callable ? 'Call' : 'Offline', callable);
      row.addEventListener('click', () => invite(name));
      onHold(row, () => openMenu(name, true));
      list.append(row);
    });
  }

  async function removeContact(name) {
    const { ok, data } = await api('DELETE', '/api/contacts/' + encodeURIComponent(name));
    if (ok) { state.contacts = data.contacts || []; renderContacts(); }
  }

  function selectTab(tab) {
    state.tab = tab;
    ['contacts', 'add', 'history', 'blocked'].forEach((t) => {
      $('tab-' + t).classList.toggle('active', t === tab);
      $('pane-' + t).hidden = t !== tab;
    });
    if (tab === 'history') loadHistory();
    if (tab === 'add') $('search').focus();
  }
  ['contacts', 'add', 'history', 'blocked'].forEach((t) => $('tab-' + t).addEventListener('click', () => selectTab(t)));

  let searchTimer = null;
  let searchSeq = 0;
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = $('search').value.trim();
    const mine = ++searchSeq;
    if (q.length < 2) {
      $('search-results').textContent = '';
      $('search-hint').hidden = false;
      $('search-hint').textContent = 'Type at least 2 letters of their username.';
      return;
    }
    searchTimer = setTimeout(async () => {
      const { ok, data } = await api('GET', '/api/users/search?q=' + encodeURIComponent(q));
      if (mine !== searchSeq || !ok) return;
      renderSearch(data.users || []);
    }, 300);
  });

  function renderSearch(users) {
    const list = $('search-results');
    list.textContent = '';
    $('search-hint').hidden = users.length > 0;
    $('search-hint').textContent = 'No one found with that name.';
    users.forEach((u) => {
      const row = makeRow(u.username, '', true);
      const tag = document.createElement('span');
      tag.className = u.blocked ? 'add-tag' : u.added ? 'added-tag' : 'add-tag';
      tag.textContent = u.blocked ? 'Blocked · tap to unblock' : u.added ? 'Added' : 'Add';
      row.append(tag);
      if (u.blocked) {
        row.addEventListener('click', async () => { await unblockUser(u.username); renderSearch(users.map((x) => (x.username === u.username ? { ...x, blocked: false } : x))); });
      } else if (!u.added) {
        row.addEventListener('click', async () => {
          const { ok, data } = await api('POST', '/api/contacts', { username: u.username });
          if (ok) {
            state.contacts = data.contacts || [];
            tag.className = 'added-tag';
            tag.textContent = 'Added';
            renderContacts();
          } else {
            showNotice(data.error || 'Could not add that person.');
          }
        });
      }
      list.append(row);
    });
  }

  function whenText(at) {
    const d = new Date(at);
    const hhmm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === new Date().toDateString()) return hhmm;
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ', ' + hhmm;
  }

  function historyLabel(h) {
    if (h.outcome === 'answered') {
      return { text: (h.direction === 'in' ? 'Incoming' : 'Outgoing') + ' · ' + formatTime(h.duration), bad: false };
    }
    if (h.outcome === 'declined') return { text: 'Declined', bad: false };
    if (h.direction === 'in') return { text: 'Missed', bad: true };
    return { text: h.outcome === 'cancelled' ? 'Cancelled' : 'No answer', bad: false };
  }

  async function loadHistory() {
    const { ok, data } = await api('GET', '/api/history');
    if (!ok) return;
    const list = $('history-list');
    list.textContent = '';
    const calls = data.calls || [];
    $('history-empty').hidden = calls.length > 0;
    calls.forEach((h) => {
      const row = makeRow(h.peer, '', true);
      const label = row.children[1];
      const sub = document.createElement('span');
      const info = historyLabel(h);
      sub.className = 'sub-line' + (info.bad ? ' bad' : '');
      sub.textContent = info.text;
      const wrap = document.createElement('span');
      wrap.append(label.cloneNode(true), sub);
      label.replaceWith(wrap);
      const when = document.createElement('span');
      when.className = 'when';
      when.textContent = whenText(h.at);
      row.append(when);
      row.addEventListener('click', () => invite(h.peer));
      onHold(row, () => openMenu(h.peer, false));
      list.append(row);
    });
  }

  /* ---------- Connection to the server ---------- */
  function connectSocket() {
    if (typeof window.io !== 'function') {
      $('login-error').textContent = 'Could not load the connection library. Refresh the page.';
      return false;
    }
    const socket = window.io({ auth: { token: state.token } });
    state.socket = socket;
    setConnected(false);

    socket.on('connect', () => {
      setConnected(true);
      loadContacts();
      startPing();
      // Back after a drop in the middle of a call: the audio carried on without us, so ask the
      // server whether the call is still on.
      clearTimeout(state.dropTimer);
      if ((state.phase === 'connecting' || state.phase === 'connected') && state.callId) {
        socket.emit('call:sync', { id: state.callId });
        setStatus(state.phase === 'connected' ? 'Connected' : 'Connecting…');
      }
    });

    socket.on('disconnect', () => {
      if (state.socket !== socket) return;
      stopPing();
      setConnected(false, 'Connection lost. Reconnecting…');
      state.online = new Set();
      state.reachable = new Set();
      renderSignal();
      if (state.phase === 'connecting' || state.phase === 'connected') {
        // The audio goes through LiveKit, so keep the call while the connection comes back.
        setStatus('Reconnecting…');
        clearTimeout(state.dropTimer);
        state.dropTimer = setTimeout(() => {
          if (!(state.socket && state.socket.connected) && (state.phase === 'connecting' || state.phase === 'connected')) {
            leaveCall({ notify: false, message: 'Connection lost.' });
          }
        }, 30000);
      } else if (state.phase !== 'idle') leaveCall({ notify: false, message: 'Connection lost.' });
      else renderContacts();
    });

    socket.on('connect_error', (err) => {
      if (state.socket !== socket) return;
      if (err.message === 'please sign in') logout('Please sign in again.');
      else setConnected(false, 'Cannot reach the server. Retrying…');
    });

    socket.on('session:replaced', () => {
      if (state.socket !== socket) return;
      logout('You signed in somewhere else, so this page was signed out.');
    });

    socket.on('presence', (data) => {
      state.online = new Set(data.online || []);
      state.reachable = new Set(data.reachable || []);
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
        invalid: 'That person is not in your contacts.',
        blocked: `You blocked ${who}. Unblock them to call.`,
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
      loadContacts(); // whoever you talk to is added, so refresh the list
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
    const speaker = $('speaker-btn');
    speaker.hidden = true;
    speaker.setAttribute('aria-pressed', 'false');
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
    $('speaker-btn').hidden = false;
    $('end-btn').querySelector('.label').textContent = 'End';
    setStatus('Connected');
    startTimer();
  }

  async function fetchToken() {
    const { ok, data } = await api('GET', `/api/token?callId=${encodeURIComponent(state.callId)}`);
    if (!ok) throw new Error(data.error || 'Could not start the call');
    return data;
  }

  async function joinRoom() {
    const lk = window.LivekitClient;
    const callId = state.callId;
    try {
      const { token, url } = await fetchToken();
      if (state.callId !== callId) return; // call ended while we were waiting

      // Echo cancellation, noise suppression and automatic gain stop a caller hearing their own voice
      // come back. They are on by default; they are spelled out here so they stay on.
      const room = new lk.Room({
        adaptiveStream: true,
        dynacast: true,
        audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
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
      room.on(lk.RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        if (state.room !== room || !participant || !participant.isLocal) return;
        state.quality = String(quality);
        renderSignal();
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

  /* ---------- Speaker ---------- */
  // A web page cannot choose between a phone's earpiece and its loudspeaker; the browser decides. What it
  // can do is play through another output device when the browser lists more than one (a computer's
  // speakers next to a headset, for example). So the button switches between "the speakers" and the
  // browser's default output when that is possible, and otherwise says plainly that it is not.
  const HEADSET_LIKE = /head(set|phone)|earphone|earbud|airpod|bluetooth|hands-?free|earpiece/i;
  const VIRTUAL_IDS = ['default', 'communications'];

  /** The output device that is the loudspeaker, or null when the browser does not show one. */
  function chooseSpeaker(devices) {
    const real = devices.filter((d) => d.deviceId && !VIRTUAL_IDS.includes(d.deviceId));
    if (real.length < 2) return null; // one output: nothing to switch between
    const named = real.find((d) => /speaker/i.test(d.label || '') && !HEADSET_LIKE.test(d.label || ''));
    return named || real.find((d) => !HEADSET_LIKE.test(d.label || '')) || null;
  }

  function noteSpeaker(text) {
    setCallError(text);
    clearTimeout(noteSpeaker.timer);
    noteSpeaker.timer = setTimeout(() => {
      if ($('call-error').textContent === text) setCallError('');
    }, 6000);
  }

  $('speaker-btn').addEventListener('click', async () => {
    const room = state.room;
    const lk = window.LivekitClient;
    if (!room || !lk) return;
    const btn = $('speaker-btn');
    const turningOn = btn.getAttribute('aria-pressed') !== 'true';
    try {
      let target = 'default';
      if (turningOn) {
        const devices = await lk.Room.getLocalDevices('audiooutput', false);
        const speaker = chooseSpeaker(devices || []);
        if (!speaker) {
          noteSpeaker('This browser has one audio output, so it cannot switch to the speaker. The Line app on Android has a Speaker button.');
          return;
        }
        target = speaker.deviceId;
      }
      const switched = await room.switchActiveDevice('audiooutput', target);
      if (switched === false) throw new Error('not switched');
      btn.setAttribute('aria-pressed', String(turningOn));
      setCallError('');
    } catch (e) {
      noteSpeaker('This browser could not switch the audio output.');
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
    state.quality = null;
    clearTimeout(state.dropTimer);
    renderSignal();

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
    if (state.tab === 'history') loadHistory();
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
