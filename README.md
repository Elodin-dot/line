# Line (V4.1: friend testing)

A browser app-to-app voice call demo. Pick who you are, tap a contact, and their screen rings with Accept and Decline. Audio goes over the internet using WebRTC through LiveKit.

## What V1 adds over V0

- **Real ringing:** the other person's screen shows an incoming call with Accept and Decline, and plays a ringtone. The caller hears a ringback tone and can cancel.
- **Online status:** each contact shows a green dot when they have the app open.
- **Clear outcomes:** offline, busy, declined, cancelled, missed (45 seconds with no answer) and ended calls each show a message.
- **Safer tokens:** a call token is only issued to the two people in an accepted call, so nobody can join other people's rooms.
- **Tests:** `npm test` runs automatic checks of all the ringing rules.

## What you need

- Node.js 18 or newer
- A free LiveKit Cloud project: https://cloud.livekit.io

## Run it on your machine

1. Create a LiveKit Cloud project. In **Settings -> Keys**, create a key. Note the **API key**, **API secret** and the **WebSocket URL** (starts with `wss://`).
2. Copy `.env.example` to `.env` and fill in the values.
3. Install and start:

   ```
   npm install
   npm run dev
   ```

4. Open http://localhost:5000 in two browser tabs (use headphones to avoid echo).
5. In tab 1 choose **Daniel**, in tab 2 choose **Moses**. Daniel taps Moses. Moses's tab rings. Moses taps **Accept** and the call connects.

Allow the microphone when the browser asks.

## Settings (.env)

| Name | Purpose |
|---|---|
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_URL` | From LiveKit Cloud |
| `APP_PASSCODE` | The invite code needed to create an account. Set this before putting the app online. |
| `AUTH_SECRET` | Optional. Signs sign-in tokens. Empty means one is derived from `LIVEKIT_API_SECRET`. |
| `PORT` | Defaults to 5000 |

## How it works

- Socket.IO keeps a live connection from every open page to the server. That is how the server knows who is online and can ring them.
- When the callee accepts, the server tells both pages. Each page then asks `/api/token` for a LiveKit token and joins the same room.
- The server keeps who is online and who is calling in memory, so a server restart ends current calls and people reconnect automatically.

## Deploy (Render, Railway or similar)

1. Push this folder to a private GitHub repo (`.env` is git-ignored, so it stays out).
2. Create a new **Web Service** from the repo.
   - Build command: `npm install`
   - Start command: `npm start`
3. Add the environment variables above in the host's dashboard.
4. Use the HTTPS URL it gives you. Browsers only allow microphone access on HTTPS or localhost, so phones need this URL.

The server must keep running to ring people. Free hosting plans that put the app to sleep when idle will wake up on the first visit, but a sleeping server cannot ring anyone, so open the page a minute before testing.

## Staying connected on phones

- The page asks the phone to keep the **screen awake** while a call rings or runs. Without this, Android Chrome stops sending your microphone as soon as the screen turns off. If you press the power button yourself, the phone still locks and the other person stops hearing you until you unlock it. Fixing that needs the native Android app (V2).
- If the connection drops (network change, phone asleep, server restart), the page reconnects by itself, and again as soon as you come back to it. A banner shows "Reconnecting…" meanwhile.
- **Free Render servers go to sleep** after a period with no visitors, and a sleeping server cannot ring anyone. As far as I know, Render's free plan sleeps after about 15 minutes of inactivity. To keep it awake while you test, a free uptime monitor (for example UptimeRobot) can request `https://YOUR-APP.onrender.com/api/health` every 5 minutes. A paid Render instance does not sleep.

## Push (ringing when the app is closed) - V2 Stage 2

The Android app can ring when it is closed or the phone is locked. This needs Firebase,
and it is **off** until you add the key. The web app and normal calls work the same without it.

1. In the Firebase console open your project -> **Build -> Firestore Database -> Create database**
   (production mode, any region). This is where phone tokens are saved, so they survive Render
   restarts and sleeps. Without it the server keeps them in memory and phones must open the app
   again after a restart.
2. **Project settings -> Service accounts -> Generate new private key.** This downloads a JSON file.
   Treat it like a password.
3. In Render -> your service -> **Environment**, add `FIREBASE_SERVICE_ACCOUNT` and paste the whole
   JSON as the value. Save (Render restarts the service). Never put this file in git.
4. Open `/api/health`. It should show `"push":true`.

How it works: each phone sends its Firebase token to `POST /api/push/register` when it signs in.
When someone calls a person who is not connected, the server sends a high-priority data message
to that person's phones and keeps the call ringing. When the phone wakes and reconnects, the server
sends the pending call again. When the caller hangs up, someone answers or the call times out,
a "cancel" message stops the ringing.

## Known limits

- **Ringing only works while the page is open** in a browser tab. Ringing a closed app needs the native Android version (V2).
- Accounts are username and password only. There is no password reset and no phone or email check yet.
- No call history yet.
- No speaker or Bluetooth switching (browsers cannot do this reliably).
- Phones may stop ringing or drop the connection when the screen locks or the browser goes to the background.

## Accounts, contacts and history (V3)

- People create an account with a username (3 to 24 letters, numbers, `-` or `_`) and a password (8 or more characters).
  If `APP_PASSCODE` is set it is the invite code asked for at sign-up.
- Passwords are stored as salted scrypt hashes. Sign-in tokens are signed and last 30 days.
- You can only call people you have added (search by username). Whoever answers your call is added automatically,
  so they can call back.
- Each person sees only the online status of their own contacts.
- Recent calls (answered, missed, declined, cancelled, with duration) are kept per person.
- Accounts are stored in Firestore when `FIREBASE_SERVICE_ACCOUNT` is set and the database exists. Otherwise they
  live in memory and are lost on every restart. `/api/health` shows `"accounts": "firestore"` or `"memory"`.
- Sign-up and sign-in attempts are rate limited per address.

## V3.1

- **Call back anyone who rang you.** If someone rings you and you miss it, you can call them back from Recent even if you never added them. People who have never rung you still have to be added first.
- **Missed-call notifications.** When a call is not answered (it times out, or the caller gives up), the callee's phone gets a quiet "Missed call" notification. Declined and answered calls do not. Needs the Android app and push to be on.

## V3.2

- **Block people.** Hold a contact (or a name in Recent) and choose Block. They leave your contacts, can no longer ring you (they only hear "unavailable"), you cannot ring them, and neither of you sees the other online. A Blocked list lets you unblock. After unblocking, add them again to call them.
- **Calls survive short drops.** If someone's connection to the server drops in the middle of a call, the call is kept for 25 seconds (`RECONNECT_GRACE_MS`) instead of ending. The audio goes through LiveKit, not this connection.
- **Signal bar.** The page shows 0 to 4 bars with a label and the round-trip time to the server, and in a call it uses LiveKit's rating of the audio connection.

## V4

- **New look** on the web page, in the same night-green and brass style as the Android app. The
  fonts (Marcellus and Hanken Grotesk, both under the SIL Open Font License) are in `public/fonts`,
  with their licence texts.
- **Change password:** `POST /api/password { current, next }`, signed in. The new password follows
  the sign-up rule (8 to 128 characters). A wrong current password answers `403`, not `401`, so an app
  does not mistake it for "please sign in again". Tries are rate-limited like sign-in. Phones that are
  already signed in stay signed in.

## V4.1: sharing the app with friends

- `/install` is a page you can send to friends. It has the download button for the Android app and the
  setup steps (allow the install, create an account, allow notifications, battery settings on Oppo and
  similar phones). The web page has a "Get the Android app" link to it.
- The button comes from the **`APK_URL`** setting on Render: after each app build, open the build page on
  expo.dev, copy the link of the Install button, and paste it into `APK_URL`. Only a plain `https://` link is
  accepted. Expo says internal build links work for anyone who has the link, unless you turn that off in the
  project settings.
- Sign-up is closed to people without the invite code (`APP_PASSCODE`). Give the code only to people you
  want to test with, and change it on Render when you want to close sign-ups again.
- The free LiveKit plan includes 5,000 participant-minutes a month (one person connected for one minute is
  one minute, so a 10-minute call between two people uses 20). When that runs out, calls stop working until
  the next month.

## V5: friend links and QR codes

- **Personal link:** every account has `https://<your-server>/u/<username>`. The app shows it as a QR code (Add tab, My code) and shares it with the Share link button. The web page shows the same QR code and a Copy button on the Add tab. The web QR uses `public/qrcode.js` (qrcode-generator, MIT, see `public/qrcode-NOTICE.txt`).
- **What a friend sees:** on an Android phone the link page offers **Open in Line**, which opens the app (or the install page if Line is missing). Anywhere else it offers **Continue in your browser**. After signing in, Line asks "Add <name>?". Nobody is added without a tap.
- **Privacy:** the link page never says whether a username exists, and it only accepts names that follow the username rule (3 to 24 letters, digits, `_` or `-`).
- **Scanning:** friends use their normal phone camera. The app has no scanner and asks for no camera permission.
- **Nothing to configure** on Render for this feature.


## V6: faster answering, speaker button on the web (version 0.8.0)

- **Call tokens while ringing.** `GET /api/token?callId=...` now works for the two people in a call while it
  is still ringing, not only after it is answered. The app uses this to join the call room during ringing,
  so answering only has to start the audio. Outsiders, signed-out requests and finished calls still get
  nothing. Old apps are unaffected (they ask for a token after answering, as before).
- **Speaker button on the web call screen.** A web page cannot pick between a phone's earpiece and its
  loudspeaker; the browser decides. The button switches to the computer's speakers when the browser lists
  more than one audio output (for example speakers next to a headset), and goes back to the default output
  when pressed again. With only one output it says so and points to the app. It is tested here with a
  stand-in for LiveKit; the real browsers and phones are the final check.
- The web page still joins the room after the call is answered (the quick-answer change is in the app).

## V6.1: closing leftover LiveKit rooms (version 0.8.1)

LiveKit bills for every participant minute while someone is connected, and nothing used to close a call's
room except the phones themselves. A phone that lost its network, or a frozen browser tab, could stay
connected long after the call ended. `rooms.js` now:

- closes a call's room 3 seconds after the call ends (everyone still in it is disconnected);
- every minute (first check 30 seconds after the server starts) closes any room named `call-<id>` that does
  not belong to a call the server knows about, and writes a line like
  `[line] closed leftover room call-... (1 were still connected)` to the log;
- never closes a room with any other name. It reports it once instead, so an old test room (for example
  `daniel__moses` from the first demo) can be found and removed by hand in the LiveKit dashboard.

Set `LIVEKIT_JANITOR=off` to turn it off. If LiveKit cannot be reached, the log says so once.


## V7: Quantum Frost, account deletion, privacy page

- **Look:** deep navy and frost blue (#0D1424, #22334F, #46607F, #7E99B3, #C3D3E0, #F4F8FB), in the web page,
  the install and invite pages and the QR code. The accent colour is still called `--brass` in the CSS so
  nothing else had to change.
- **Delete account:** `POST /api/account/delete { password }` removes the account, its call list, push
  addresses, and the name from everyone's contact and blocked lists, closes the person's open connection,
  and frees the username. `/delete-account` is a public page that does the same without the app.
- **Sign-in tokens now carry when they were issued.** A token only works for the account it was issued to,
  so a deleted name that someone else registers later cannot be opened with an old token. Tokens issued
  before this version keep working for accounts that existed then.
- **Every request now checks that the account still exists** (one extra database read per request).
- **`/privacy`:** the privacy policy page. Set `PRIVACY_CONTACT_EMAIL` and `DEVELOPER_NAME` on Render.
- Tests: `npm test` runs 70 checks, including deletion and both pages.
