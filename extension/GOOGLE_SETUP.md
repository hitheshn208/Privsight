# Google Calendar setup (one time)

PrivSight signs in with the Google account of the Chrome profile (`chrome.identity`) and calls Google Calendar from the extension. The sign-in token stays in Chrome and is never sent to the backend or the AI.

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
   - Application type: **Chrome Extension**
   - Item ID: `nfcnoabcibhilppheblgpbjepecfbboa`
4. Copy the client ID (`….apps.googleusercontent.com`) into `extension/manifest.json`:

```json
"oauth2": {
  "client_id": "YOUR_ID.apps.googleusercontent.com",
  ...
}
```

5. Reload the extension in `chrome://extensions`.

## 3. Connect

- **Settings page** (PrivSight's options, "Saved logins"): **Google Calendar → Connect**.
- **Or during a task**: when the agent needs the calendar, the island asks **Connect Google Calendar?**

## Things to know (Testing mode)

- **Only listed test users can sign in.** Anyone else sees "Access blocked: app is being tested".
- **An "unverified app" warning is expected.** Click **Continue**.
- **Consent lapses after 7 days.** Connect again the day before a demo.
- **`getAuthToken` uses the Chrome profile's Google account.** Sign Chrome into a test-user account.
- **Disconnect** on the settings page revokes PrivSight's access.

## Try it

- "Find a free hour for me tomorrow afternoon": the agent checks your busy times.
- "Book a haircut this weekend when I'm free, and add it to my calendar": the agent checks, books, then asks before adding the event.
