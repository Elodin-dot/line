// The two public pages Google Play asks for: a privacy policy and a way to delete an account
// without installing the app. Both are plain HTML in the same look as the rest of Line.

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** A plain email address, or null. Anything else is ignored rather than shown on a public page. */
function cleanEmail(raw) {
  const value = String(raw || '').trim();
  return /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(value) && value.length <= 120 ? value : null;
}

function cleanText(raw, fallback) {
  const value = String(raw || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  return value || fallback;
}

function shell(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#0D1424" />
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/png" href="/favicon.png" />
  <link rel="stylesheet" href="/style.css" />
  <style>
    .doc { max-width: 640px; }
    .doc h1 { margin-top: 36px; }
    .doc h2 { font-family: var(--display); font-weight: 400; font-size: 1.25rem; margin: 30px 0 8px; }
    .doc p, .doc li { color: var(--text); line-height: 1.6; }
    .doc ul { padding-left: 1.2em; margin: 8px 0; }
    .doc .meta { color: var(--muted); font-size: 0.9rem; }
    .doc a { color: var(--brass); }
    .doc form { margin-top: 8px; display: grid; gap: 4px; }
    .doc form .primary { margin-top: 22px; }
    .doc .error { color: var(--garnet-text); min-height: 1.4em; }
    .doc .done { color: var(--online); }
  </style>
</head>
<body>
  <main class="app doc">
    <h1 class="brand">Line</h1>
    <span class="rule" aria-hidden="true"></span>
${body}
  </main>
</body>
</html>`;
}

function privacyPage({ developer, contact } = {}) {
  const who = escapeHtml(cleanText(developer, 'the developer of Line'));
  const email = cleanEmail(contact);
  const reach = email
    ? `Email <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>.`
    : 'Use the developer contact shown on the Line page in the Google Play Store.';
  return shell('Line privacy policy', `
    <h2 style="margin-top:20px">Privacy policy</h2>
    <p class="meta">Last updated 22 December 2026. Line is made by ${who}.</p>
    <p>Line lets you call other people over the internet. This page says what Line keeps about you, who else handles it, and how to remove it.</p>

    <h2>What Line keeps</h2>
    <ul>
      <li><b>Your account:</b> your username and a scrambled (hashed) form of your password. Line cannot read your password.</li>
      <li><b>Your people:</b> the usernames you added as contacts and the usernames you blocked.</li>
      <li><b>Your call list:</b> for each call, who it was with, whether it was incoming or outgoing, how it ended, when it happened and how long it lasted.</li>
      <li><b>A notification address for each phone you are signed in on.</b> Google's messaging service gives the app this address so a call can ring when Line is closed. It is removed when you sign out.</li>
      <li><b>On your phone only:</b> your settings, your sign-in, and notification choices.</li>
    </ul>

    <h2>Calls</h2>
    <p>Line does not record calls and does not store call audio. The audio travels between the two phones through LiveKit Cloud servers, encrypted while it moves. LiveKit sees the temporary room name and the usernames taking part so it can connect the call. The microphone is used only during a call.</p>

    <h2>What Line does not collect</h2>
    <p>Line does not read your phone contacts, messages or location, does not use the camera, and has no advertising or analytics tools. Nothing is sold.</p>

    <h2>Who else handles data</h2>
    <ul>
      <li><b>Google (Firebase):</b> stores accounts, contacts and call lists in a database, and delivers call notifications.</li>
      <li><b>LiveKit:</b> carries the call audio.</li>
      <li><b>Render and Cloudflare:</b> run and protect the Line server. Like any web host, they can see the internet address (IP address) of a connection in their logs for a limited time.</li>
    </ul>

    <h2>How long data is kept</h2>
    <p>Your account data is kept until you delete your account. Nothing else is kept after that, except as described below.</p>

    <h2>Deleting your account</h2>
    <p>In the app: Settings, then Account, then Delete account. Without the app: open <a href="/delete-account">the deletion page</a> and sign in. Deleting removes your account, contacts, blocked list, call list and notification addresses, and removes your username from other people's contact and blocked lists.</p>
    <p>Two things remain. Other people's call lists may still show your username next to calls you had with them, because that is their record of their own calls. Hosting providers may keep connection logs for a short period.</p>

    <h2>Questions</h2>
    <p>${reach}</p>
`);
}

function deletePage({ developer } = {}) {
  const who = escapeHtml(cleanText(developer, 'Line'));
  return shell('Delete your Line account', `
    <h2 style="margin-top:20px">Delete your Line account</h2>
    <p>This removes your account, your contacts and blocked list, your call list and your notification addresses from Line (${who}). It cannot be undone, and your username becomes available to anyone else.</p>
    <p class="meta">Other people's own call lists may still show your username. <a href="/privacy">Privacy policy</a></p>
    <form id="del" autocomplete="off">
      <label class="field">Username
        <input id="u" name="username" autocapitalize="none" autocorrect="off" maxlength="24" required />
      </label>
      <label class="field">Password
        <input id="p" name="password" type="password" maxlength="128" required />
      </label>
      <button class="primary" id="go" type="submit" style="background:var(--garnet);border-color:var(--garnet);color:#fff">Delete my account</button>
      <p class="error" id="msg" role="alert"></p>
    </form>
    <script>
      const form = document.getElementById('del');
      const msg = document.getElementById('msg');
      const go = document.getElementById('go');
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        msg.className = 'error';
        msg.textContent = '';
        if (!confirm('Delete this account for good?')) return;
        go.disabled = true;
        try {
          const username = document.getElementById('u').value.trim();
          const password = document.getElementById('p').value;
          const login = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
          const session = await login.json().catch(() => ({}));
          if (!login.ok) throw new Error(session.error || 'Wrong username or password');
          const res = await fetch('/api/account/delete', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session.token }, body: JSON.stringify({ password }) });
          const out = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(out.error || 'The account was not deleted');
          form.reset();
          form.hidden = true;
          msg.className = 'done';
          msg.textContent = 'Your account was deleted.';
          form.parentNode.insertBefore(msg, form);
        } catch (err) {
          msg.textContent = err.message;
        } finally {
          go.disabled = false;
        }
      });
    </script>
`);
}

module.exports = { privacyPage, deletePage, cleanEmail };
