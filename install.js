// The "Install Line on Android" page, shared with friends as https://<your-server>/install.
// The download link comes from the APK_URL setting on the server (the build link from Expo),
// so it can be changed on Render without touching the code.

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Only a plain https link is accepted. Anything else is treated as "not set". */
function cleanApkUrl(raw) {
  const value = String(raw || '').trim();
  if (!/^https:\/\/[^\s"'<>]+$/i.test(value)) return null;
  return value;
}

function installPage(apkUrl) {
  const url = cleanApkUrl(apkUrl);
  const download = url
    ? `<a class="primary" href="${escapeHtml(url)}" rel="noopener">Download Line for Android</a>`
    : `<p class="notice">The download link is not ready yet. Ask the person who invited you.</p>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#0B1F1B" />
  <title>Install Line</title>
  <link rel="icon" type="image/png" href="/favicon.png" />
  <link rel="stylesheet" href="/style.css" />
  <style>
    .install h1 { margin-top: 36px; }
    .install ol { padding-left: 1.2em; margin: 18px 0 0; }
    .install li { margin: 0 0 14px; color: var(--text); }
    .install li span { display: block; color: var(--muted); font-size: 0.9rem; }
    .install a.primary { display: block; text-align: center; text-decoration: none; line-height: 52px; }
    .install .also { margin-top: 28px; color: var(--muted); font-size: 0.95rem; }
    .install .also a { color: var(--brass); }
  </style>
</head>
<body>
  <main class="app install">
    <h1 class="brand">Line</h1>
    <span class="rule" aria-hidden="true"></span>
    <p class="sub">Calls over the internet that feel like a phone call.</p>
    ${download}
    <ol>
      <li>Tap the button above to download the app.
        <span>Your phone may say the file can harm your device. That message appears for every app that is not from the Play Store.</span></li>
      <li>Open the downloaded file and tap Install.
        <span>If Android asks, allow your browser to install apps, then go back and tap Install.</span></li>
      <li>If Play Protect says it has not seen this app before, choose More details, then Install anyway.
        <span>Line is a private test version, so Google has not checked it yet. It does not ask for access to your messages or your phone contacts.</span></li>
      <li>Open Line, tap New here, and create your account.
        <span>You need the invite code from the person who invited you.</span></li>
      <li>Allow notifications and the microphone when asked.
        <span>Notifications are how a call can ring when Line is closed.</span></li>
      <li>On Oppo, Xiaomi, Vivo and similar phones, open Settings, then Apps, then Line. Turn on Auto-launch and set battery use to Unrestricted.
        <span>Without this, those phones can stop calls from ringing.</span></li>
    </ol>
    <p class="also">No Android phone? <a href="/">Use Line in your browser</a>. It works on computers and iPhones, but it only rings while the page is open.</p>
  </main>
</body>
</html>`;
}

module.exports = { installPage, cleanApkUrl };
