# Calendy - Annual Calendar Viewer

A beautiful, minimal, and mobile-friendly year-at-a-glance view of your Google Calendar.
Built upon the idea of [calendar by neatnik](https://source.tube/neatnik/calendar).

A publicly hosted version is available at [calendy-79636.web.app](https://calendy-79636.web.app/) if you want to play with it.

**A Google account is required.** There is no guest mode or manual calendar import.
Self-deploying gives you your own copy, but it still uses Google Calendar and Firebase.
Access to the hosted version depends on its Google OAuth configuration; use the steps
below to run a personal copy with your own account.

<img src="./public/calendy.png" alt="Calendy app icon" width="120" />

![Calendy screenshot](./screenshot.png)

Calendy is **read-only**. It requests the `calendar.readonly` scope, so it can show your
calendar but can never create, change or delete anything in it.

## Features

- See an entire year or quarter of your Google Calendar at a glance in a high-density grid.
- Full-day events fill the day; a compact `+N` badge reveals every overlapping or timed event.
- Hover or tap any occupied day for complete titles, all-day ranges, and scheduled times.
- Restore meaningful event styles with five solid colors, stripes, dots, and transparent display.
- Pick one or several calendars from the same account to view together - they do not have to include the primary one.
- Optionally hide exact duplicate events across the calendars you are viewing.
- Four curated themes: Modern Blue, Forest (Sepia), Pastel, and Dark Mode.
- Responsive layout across desktop and mobile devices.
- Markdown export of everything in the range you are viewing.
- Pre-configured GitHub Actions for automated deployment to Firebase Hosting.

## How events are displayed

The longest all-day event is the named chip for a day. A single all-day event
needs no extra badge; any additional all-day or timed events contribute to a
universal `+N`. A day containing only scheduled events stays visually open and
shows `+1`, `+2`, and so on.

Hovering or tapping the chip or badge opens one unified detail view. All-day
rows show their complete date range, scheduled rows show their time, and long
titles wrap instead of relying on a browser tooltip. On mobile the same content
opens as a bottom sheet.

Google event colors are respected. Events without one receive a stable
automatic color. Select the color line beside an event to cycle through the
legacy solid, striped, dotted, and transparent styles; overrides are saved
locally immediately, then synced through Firestore per calendar and recurring
series so the same meaning follows you across devices.

## Data

- **Events** are fetched directly from Google Calendar and cached in the browser per
  signed-in user, calendar and year. After 1 hour they are considered stale and
  refreshed while the app is in use; this is not an automatic deletion deadline.
  The event cache is kept across reloads for the same user, synced across open
  tabs, and cleared on logout or account changes. Pending requests cannot refill
  it after the session ends. Calendy does not copy event contents to Firestore
  or another app server.
- **Calendar access tokens** are kept in `localStorage`, tied to the signed-in user,
  shared across open tabs for up to an hour, and cleared on logout or account changes.
- **Event style overrides** are cached locally by calendar and event/series ID, then synced
  to an owner-only Firestore document after a short debounce. They contain no titles, dates,
  times, or other event contents.
- **Settings** - theme, view range, and which calendar you picked - are also stored in
  Firestore, so they follow you across devices.

## Run your own copy

You need a Google account, Git and **Node.js 22.12 or newer**. The simplest setup uses
Firebase Hosting, Firebase Authentication and Firestore in one project.
Replace `YOUR_PROJECT_ID` below with your Firebase project's actual ID.

### 1. Download and install

```bash
git clone https://github.com/powahftw/calendy.git
cd calendy
npm ci
```

### 2. Set up Firebase

In the [Firebase Console](https://console.firebase.google.com/):

- Create a project and register a **Web app** under **Project settings → General**.
- Enable **Authentication → Sign-in method → Google**, choosing a support email.
- Create the default **Cloud Firestore** database in **production mode** (not test mode).
- Copy `.env.example` to `.env.local`. Fill all `VITE_FIREBASE_*` values using the Web
  app's configuration. You do not need to enable Cloud Storage.

### 3. Allow Google Calendar access

Open the **same project** in [Google Cloud Console](https://console.cloud.google.com/).

- Enable **Google Calendar API** under **APIs & Services → Library**.
- In **Google Auth Platform**, complete the app name, support email and contact details.
  Set the audience to **External**, keep publishing status **Testing**, and add your
  Google email under **Test users**. Add anyone else who will use your personal copy.
- Under **Data Access**, add `https://www.googleapis.com/auth/calendar.readonly`.
- Under **Clients**, open the Web client used by Firebase's Google sign-in provider
  (its client ID is shown in Firebase Authentication's Google provider settings).
  Use that same client ID for `VITE_GOOGLE_CALENDAR_CLIENT_ID` in `.env.local`.
- Add these **Authorized JavaScript origins**:
  `http://localhost:5173`, `https://YOUR_PROJECT_ID.web.app`, and
  `https://YOUR_PROJECT_ID.firebaseapp.com`.
- Keep/add these **Authorized redirect URIs**:
  `https://YOUR_PROJECT_ID.web.app/__/auth/handler` and
  `https://YOUR_PROJECT_ID.firebaseapp.com/__/auth/handler`.
- Back in Firebase **Authentication → Settings → Authorized domains**, add
  `localhost`, `YOUR_PROJECT_ID.web.app`, and `YOUR_PROJECT_ID.firebaseapp.com`
  if they are not already listed. Enter domains here without `https://`.

Testing is suitable for a personal copy: only listed testers can connect, and Google
asks them to authorize again after seven days. For a public app, configure production
access and complete Google's applicable sensitive-scope verification process.
See [Google's audience settings](https://support.google.com/cloud/answer/15549945).

### 4. Choose your Hosting site and run locally

In `firebase.json`, the `hosting` array currently contains the maintainer's two sites.
**Keep only its first object**, change its `site` from `calendy-79636` to your
`YOUR_PROJECT_ID`, and keep its headers, rewrites and `public: "dist"` unchanged.
Firebase creates a default Hosting site with the same ID as the project; you do not
need the maintainer's `calendy-readonly` site.

Sign in to the Firebase CLI and deploy the included database rules:

```bash
npx firebase login
npx firebase deploy --project YOUR_PROJECT_ID --only firestore:rules
npm run dev
```

Open `http://localhost:5173`, sign in with a listed test account, allow read-only
Calendar access and choose the calendars to display. Restart the development server
after changing `.env.local`.

### 5. Publish your copy

```bash
npm run build
npx firebase deploy --project YOUR_PROJECT_ID --only hosting
```

Open `https://YOUR_PROJECT_ID.web.app`. Rebuild and deploy again after changing
configuration or code. Keep `.env.local` out of Git; never put a client secret or
service-account private key into a `VITE_*` variable, since those values go into the browser.

**Common setup problems:** “Access blocked” usually means your account is missing
from Test users; `auth/unauthorized-domain` means the domain is missing from Firebase;
`redirect_uri_mismatch` means the exact handler URL is missing from the OAuth client;
“insufficient permissions” when saving settings means the bundled Firestore rules
have not been deployed to the same project. “Sign-in Unavailable” means a Firebase
value is missing from `.env.local` when the app is built.

The bundled GitHub deployment workflows target the maintainer's sites. They are not
needed for these manual steps. If you enable Actions in a fork, first change their
Hosting targets and configure your own Firebase service-account and `VITE_*` secrets;
otherwise leave the deployment workflows disabled.

## Development checks

```bash
npm run lint
npm run typecheck
npx vitest run
npm run build
```

## Tech Stack

- **Framework**: React 19 + Vite
- **Calendar data**: Google Calendar API (read-only), cached in `localStorage`
- **Settings storage**: Firebase Firestore
- **Authentication**: Firebase Auth (Google)
- **Styling**: Vanilla CSS (Custom Variable System)
- **Deployment**: GitHub Actions + Firebase Hosting
