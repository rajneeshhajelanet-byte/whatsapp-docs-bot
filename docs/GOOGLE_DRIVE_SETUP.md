# Google Drive setup: getting a refresh token that doesn't expire

This guide connects the bot to Google Drive with read-only access. By the end you'll have three values:

| Variable | What it is |
|---|---|
| `GOOGLE_DRIVE_CLIENT_ID` | ID of the OAuth client (ends in `.apps.googleusercontent.com`) |
| `GOOGLE_DRIVE_CLIENT_SECRET` | The OAuth client's secret (starts with `GOCSPX-`) |
| `GOOGLE_DRIVE_REFRESH_TOKEN` | Long-lived token for the Google account that can see the Drive folders (starts with `1//`) |

**Google Cloud Console never shows a refresh token.** You get one by signing in once through the OAuth Playground (Part 5).

> Order matters. Publish the app (Part 4) **before** generating the refresh token (Part 5). Tokens created while the app is in *Testing* stop working after 7 days.

## Flowchart

```mermaid
flowchart TD
    A([Start]) --> P1["Part 1: Enable the Google Drive API"]
    P1 --> P2["Part 2: Create a Web OAuth client<br/>redirect URI = developers.google.com/oauthplayground<br/>save the client secret"]
    P2 --> P3["Part 3: Branding<br/>app name, support email, home page,<br/>privacy link, authorised domain, no logo"]
    P3 --> P4{"Part 4: Audience<br/>Publish app clickable?"}
    P4 -- "No (grey)" --> P3
    P4 -- Yes --> P4b["Publish app → Confirm<br/>Status: In production"]
    P4b --> P5["Part 5: OAuth Playground<br/>gear: use own client ID + secret<br/>scope: drive.readonly → Authorize APIs"]
    P5 --> W{"Warning screen?"}
    W -- "Google hasn't verified this app" --> W1["Go to app (unsafe) → Continue"]
    W -- "Access blocked: Error 403" --> P4b
    W1 --> X["Exchange authorization code for tokens"]
    X --> C{"refresh_token_expires_in<br/>in the response?"}
    C -- "Yes (604799 = 7 days)" --> P4b
    C -- No --> P6["Part 6: Save the 3 values<br/>.env (quotes OK)<br/>Netlify env vars (no quotes)"]
    P6 --> D["Netlify: Trigger deploy"]
    D --> P7{"Part 7: Run the check script"}
    P7 -- "Drive API 403 accessNotConfigured" --> P1
    P7 -- "invalid_grant" --> P5
    P7 -- "invalid_client" --> P6
    P7 -- "Token OK + Drive 200" --> M["/admin → Google Drive<br/>map each institute's folder"]
    M --> Z([Done: token doesn't expire])
```

---

## Part 1: Turn on the Google Drive API

1. Open [Google Cloud Console](https://console.cloud.google.com/) and select your project at the top.
2. Go to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
3. Wait a few minutes before testing.

If you skip this step, the token still works, but every Drive request fails with:
`403 – Google Drive API has not been used in project … or it is disabled (accessNotConfigured)`.

---

## Part 2: Create the OAuth client

1. Go to **Google Auth Platform → Clients → + Create client**.
2. **Application type:** *Web application*. Give it any name.
3. Under **Authorised redirect URIs**, add:
   ```
   https://developers.google.com/oauthplayground
   ```
4. Click **Create**. **Copy the client secret right away and store it somewhere safe.** You can't view it again later. If you lose it, open the client, click **+ Add secret**, and use the new one.

Older clients in the list (for example a "Desktop client" marked with ⚠️) aren't used by the bot. You can ignore them.

---

## Part 3: Fill in Branding

The **Publish app** button stays grey until Branding is complete.

Go to **Google Auth Platform → Branding** and fill in:

| Field | Value |
|---|---|
| App name | e.g. `WhatsApp Docs Bot` |
| User support email | your Gmail |
| App logo | **Leave empty.** A logo means Google has to verify the app first |
| Application home page | `https://<your-site>.netlify.app` |
| Application privacy policy link | `https://<your-site>.netlify.app/privacy.html` (served from `public/privacy.html`) |
| Application Terms of Service link | optional, can stay empty |
| Authorised domains → + Add domain | `<your-site>.netlify.app` (no `https://`, no trailing `/`) |
| Developer contact information | your email |

Before saving, open the home page and the privacy link in a browser and check they load. Then click **Save**.

---

## Part 4: Publish the app (set it to production)

1. Go to **Google Auth Platform → Audience**.
2. Under **Publishing status**, click **Publish app → Confirm**.
3. The status should now read **In production**.

| Publishing status | Refresh token lifetime |
|---|---|
| Testing | Expires after **7 days** (and only listed *test users* can sign in) |
| **In production** | **No fixed expiry** |

Notes:
- **You don't need Google verification** for this. Users see a "Google hasn't verified this app" warning, which is fine because only your own account signs in.
- **Don't click "Make internal".** That's only for Google Workspace organisations.
- The **Test users** list doesn't matter once the app is in production. If you do sign in while it's still in Testing, the account must be on that list. Otherwise you get *"Access blocked: … has not completed the Google verification process – Error 403: access_denied"*.

---

## Part 5: Get the refresh token from the OAuth Playground

1. Open https://developers.google.com/oauthplayground
2. If an old response is still showing, click the **X** at the top left to clear it.
3. Click the **⚙️ gear** (top right):
   - Tick **Use your own OAuth credentials**.
   - Paste your **OAuth Client ID** and **OAuth Client secret**.

   If you skip this, the Playground uses its own client and revokes the token after 24 hours.
4. **Step 1:** in **Input your own scopes**, paste:
   ```
   https://www.googleapis.com/auth/drive.readonly
   ```
   Then click **Authorize APIs**.
5. Sign in with the Google account that can see the Drive folders (including any nested folders).
6. On **"Google hasn't verified this app"**, click **Go to <app name> (unsafe)**, then **Continue**, and allow access. This is expected for your own unverified app.
7. **Step 2:** click **Exchange authorization code for tokens** right away. The code expires within minutes and only works once. If the exchange fails, redo Step 1.
8. Check the JSON response:
   - ✅ It contains `"refresh_token": "1//…"`.
   - ✅ It does **not** contain `"refresh_token_expires_in"`. If that line appears (for example `604799`, which is 7 days), the app was still in Testing. Publish it (Part 4) and repeat this part.
   - ✅ The `Date:` header shows the current time, not an old response.
9. Copy the token **from the page**, without the surrounding quotes. Don't retype it from a screenshot, because `l`/`I` and `0`/`O` are easy to confuse.

---

## Part 6: Save the credentials

### Local `.env`
```
GOOGLE_DRIVE_CLIENT_ID="<client id>"
GOOGLE_DRIVE_CLIENT_SECRET="<client secret>"
GOOGLE_DRIVE_REFRESH_TOKEN="<refresh token>"
```
Double quotes are fine in `.env`. The file is git-ignored, so never commit it.

### Netlify
1. Go to **Project configuration → Environment variables**.
2. Add or edit all three variables. **Paste the values without quotes.** Netlify keeps quotes as part of the value, which breaks the token.
3. Go to **Deploys → Trigger deploy → Deploy project**. New variables only take effect after a redeploy.

---

## Part 7: Check that it works

From the project folder, run this to test the values in `.env`. It doesn't print any secrets:

```bash
node -e '
const fs=require("fs");const env={};
for(const l of fs.readFileSync(".env","utf8").split(/\r?\n/)){const m=l.match(/^\s*([A-Z_]+)\s*=\s*"?(.*?)"?\s*$/);if(m)env[m[1]]=m[2];}
const body=new URLSearchParams({client_id:env.GOOGLE_DRIVE_CLIENT_ID,client_secret:env.GOOGLE_DRIVE_CLIENT_SECRET,refresh_token:env.GOOGLE_DRIVE_REFRESH_TOKEN,grant_type:"refresh_token"});
fetch("https://oauth2.googleapis.com/token",{method:"POST",body}).then(r=>r.json()).then(async t=>{
  if(!t.access_token) return console.log("Token FAILED:",t.error,t.error_description);
  console.log("Token OK | scope:",t.scope,"| expires_in field:",t.refresh_token_expires_in??"none (good)");
  const r=await fetch("https://www.googleapis.com/drive/v3/files?pageSize=5&fields=files(mimeType)",{headers:{Authorization:"Bearer "+t.access_token}});
  const j=await r.json(); console.log("Drive API:",r.status,j.error?j.error.message.slice(0,200):"files visible: "+j.files.length);
});'
```

Expected output:
```
Token OK | scope: https://www.googleapis.com/auth/drive.readonly | expires_in field: none (good)
Drive API: 200 files visible: 5
```

| Result | Meaning / fix |
|---|---|
| `Token FAILED: invalid_grant` | The token was revoked, expired, or mistyped. Repeat Part 5 |
| `Token FAILED: invalid_client` | The client ID or secret is wrong. Check Part 6 |
| `expires_in field: 604799` | The token was created in Testing mode. Publish the app and repeat Part 5 |
| `Drive API: 403 … accessNotConfigured` | The Drive API isn't enabled. Do Part 1 |

After deploying, open `https://<your-site>.netlify.app/admin` and map each institute's Drive folder under **Google Drive** (see the *Google Drive knowledge source* section in [README.md](../README.md)).

### Optional: speed up answers with Cloudflare D1

The bot can search a Cloudflare D1 full-text index before reading Drive. This stores extracted text chunks and their Drive source links; it does not copy original files. See [README.md](../README.md#optional-cloudflare-d1-text-index) for D1 creation, Worker deployment, and Netlify environment-variable setup. Once deployed, select an institute in `/admin` → Google Drive and click **Sync search index now**. Syncs run in a Netlify background function, and a daily sync is queued at 05:00 UTC; check Netlify function logs for completion and skipped-file counts. Without the D1 variables, answers continue to use live Drive reading.

---

## When the token can still stop working

Even in production, a refresh token is revoked if:
- it isn't used for **6 months** (regular bot traffic prevents this)
- someone removes the app at https://myaccount.google.com/permissions
- more than about **100** tokens are created for the same account and client (the oldest are dropped)
- the OAuth client is deleted, or goes unused for 6 months

To fix it, repeat Part 5 and update `.env` and Netlify (Part 6).

---

## Security

- Keep the client secret and refresh token in `.env` and in Netlify environment variables only. Never put them in GitHub, browser code, chats, or screenshots.
- If either one gets exposed, replace it:
  - **Client secret:** on the client page, click **+ Add secret**, update `.env` and Netlify, redeploy, then disable and delete the old secret.
  - **Refresh token:** revoke access at https://myaccount.google.com/permissions, then repeat Part 5.
