// The page a friend lands on after scanning a Line code or tapping a shared link:
//   https://<your-server>/u/<name>
// It never says whether the name exists. It only offers three ways in: open the app, get the app,
// or use the browser version (which then asks "Add <name>?" after sign-in).

const NAME_RE = /^[A-Za-z0-9_-]{3,24}$/;
const PACKAGE = 'ng.name.projectline.line';

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** A valid username, or null. */
function cleanName(raw) {
  const name = String(raw || '');
  return NAME_RE.test(name) ? name : null;
}

/**
 * Android link that opens Line if it is installed and otherwise falls back to the install page.
 * The name is already checked, so nothing unexpected can be placed in the link.
 */
function androidIntent(name, origin) {
  const fallback = encodeURIComponent(`${origin}/install`);
  return `intent://add/${name}#Intent;scheme=projectline;package=${PACKAGE};S.browser_fallback_url=${fallback};end`;
}

function invitePage(name, { origin, android }) {
  const safe = escapeHtml(name);
  const buttons = android
    ? `<a class="primary" href="${escapeHtml(androidIntent(name, origin))}">Open in Line</a>
    <p class="also">No app yet? <a href="/install">Get Line for Android</a>. Or <a href="/?add=${encodeURIComponent(name)}">use it in your browser</a>.</p>`
    : `<a class="primary" href="/?add=${encodeURIComponent(name)}">Continue in your browser</a>
    <p class="also">On an Android phone? Open this page there to use the app, which rings even when it is closed. <a href="/install">Get Line for Android</a>.</p>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#0D1424" />
  <meta name="robots" content="noindex" />
  <title>Add ${safe} on Line</title>
  <link rel="icon" type="image/png" href="/favicon.png" />
  <link rel="stylesheet" href="/style.css" />
  <style>
    .invite h1 { margin-top: 36px; }
    .invite .who { font-family: var(--display, inherit); font-size: 1.9rem; margin: 22px 0 4px; word-break: break-word; }
    .invite a.primary { display: block; text-align: center; text-decoration: none; line-height: 52px; margin-top: 22px; }
    .invite .also { margin-top: 22px; color: var(--muted); font-size: 0.95rem; }
    .invite .also a { color: var(--brass); }
  </style>
</head>
<body>
  <main class="app invite">
    <h1 class="brand">Line</h1>
    <span class="rule" aria-hidden="true"></span>
    <p class="who">${safe}</p>
    <p class="sub">wants to be on your Line contacts, so you can call each other over the internet.</p>
    ${buttons}
  </main>
</body>
</html>`;
}

module.exports = { invitePage, cleanName, androidIntent };
