# Google Calendar setup (one time)

PrivSight signs in with Google through `chrome.identity.launchWebAuthFlow` (any Google account) and calls Google Calendar from the extension. The sign-in token is kept in memory only (session storage, gone when Chrome closes) and is never sent to the backend or the AI.

What the agent can do:
- See only **when** you are busy. It uses Google's free/busy API, so it never gets event names, people or places.
- **Add an event**, after you click **Add** in the island.

## 1. Extension ID (already done)

`manifest.json` has a `"key"`, so the extension ID is the same on every machine:

```
nfcnoabcibhilppheblgpbjepecfbboa
```

`node scripts/make-extension-key.mjs` prints it again. The private key lives in `scripts/.keys/`, which is git-ignored and only needed to pack a `.crx`.

## 2. Google Cloud project

1. Go to <https://console.cloud.google.com/>, create a project and enable the **Google Calendar API**.
2. Open **Google Auth Platform** (formerly "OAuth consent screen"):
   - **Branding**: app name "PrivSight" and your support email.
   - **Audience**: User type **External**, Publishing status **Testing**.
   - **Test users**: add every Gmail account that will sign in (team, demo account), up to 100.
   - **Data access**: add the scopes
     - `https://www.googleapis.com/auth/calendar.freebusy`
     - `https://www.googleapis.com/auth/calendar.events.owned`
3. **Clients → Create client**:
   - Application type: **Web application** (not "Chrome Extension": Google no longer supports that sign-in flow for unpublished extensions; it fails with "Custom URI scheme is not supported on Chrome apps").
   - Name: `PrivSight web`
   - **Authorized redirect URIs**: add exactly
     ```
     https://nfcnoabcibhilppheblgpbjepecfbboa.chromiumapp.org/
     ```
     (with the trailing slash). Leave "Authorized JavaScript origins" empty.
4. Copy the client ID (`….apps.googleusercontent.com`) into `extension/manifest.json`. You don't need the client secret.

```json
"oauth2": {
  "client_id": "YOUR_ID.apps.googleusercontent.com",
  ...
}
```

5. Reload the extension in `chrome://extensions`.

## 3. Connect

- **Dashboard** (the ⊞ button in the PrivSight panel): **Google Calendar → Sign in with Google**. The same section shows whether you're connected and has **Disconnect**.
- **Or during a task**: when the agent needs the calendar, the island asks **Connect Google Calendar?**

## Things to know (Testing mode)

- **Only listed test users can sign in.** Anyone else sees "Access blocked: app is being tested".
- **An "unverified app" warning is expected.** Click **Continue**.
- **Consent lapses after 7 days.** Connect again the day before a demo.
- **Any test-user Google account works**; it doesn't have to be the one signed into Chrome. The sign-in lasts about an hour and is renewed silently while you stay signed in to Google.
- **Disconnect** in the dashboard's Google Calendar section revokes PrivSight's access.

## Try it

- "Find a free hour for me tomorrow afternoon": the agent checks your busy times.
- "Book a haircut this weekend when I'm free, and add it to my calendar": the agent checks, books, then asks before adding the event.
