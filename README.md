# WhatsApp Docs Bot

A WhatsApp chatbot that answers questions from each institute's own documents. Every institute has its own short code and documents, and the bot remembers which institute each sender has selected.

- **Hosting:** Netlify (auto-deploys from the GitHub repo)
- **Webhook:** Netlify Function `netlify/functions/webhook.mjs` → `/webhook`
- **AI:** Gemini 3.5 Flash-Lite (REST API, no npm package)
- **WhatsApp:** Meta WhatsApp Cloud API

## How it works

1. **GET `/webhook`**: Meta verification. It compares `hub.verify_token` with `VERIFY_TOKEN` and returns `hub.challenge` if they match.
2. A new WhatsApp sender includes a college code (e.g. `DBIT`) in their message. The bot remembers that code for the sender in Netlify Blobs and answers from that college's knowledge source.
3. Later messages don't need the code. Sending another known code switches that sender to a different college.
4. Each college's public page (`/<CODE>`, e.g. `/dbit`) has a button for the shared WhatsApp number that prefills the code. The admin page also provides a direct `wa.me` link that can be shared as a QR code.
5. Senders with no college selected receive the list of available college codes. An optional `phoneNumberIds` mapping can assign a default college to specific WhatsApp Phone Number IDs.
6. The first successful college reply includes a short welcome message. Later replies to the same sender don't repeat the greeting.
7. Answers come only from the selected college's knowledge source. The bot doesn't guess unsupported facts; it asks the user to contact the office instead.

Users can also send a **photo or PDF** (JPG, PNG, WebP or PDF, up to 10 MB), optionally with a question as the caption. The bot sends it to Gemini together with the college information and answers about it; without a caption it explains what the document says. The file is used only for that answer and is never stored. Photos from a registered **staff** number are still treated as accreditation evidence uploads instead. For other message types (voice notes, stickers, etc.), the bot asks the user to type their question. Delivery and read status events are only acknowledged.

Anything in the college's files, including images and PDFs in its Google Drive folder (for example a textbook page), counts as answerable, even if it isn't a typical college topic. Give Drive images descriptive names (e.g. `private-vehicles-poem.jpg`): when a folder has more than 12 files, files whose names match the question are picked first.

## Project structure

```
whatsapp-docs-bot/
├── netlify/
│   └── functions/
│       ├── admin.mjs       # Password-protected institute/document API
│       ├── workspace.mjs   # Isolated institute spreadsheet workspace API
│       ├── institute.mjs   # Public page for /<CODE>
│       ├── webhook.mjs     # GET verify + POST message handler
│       └── lib/            # Institute storage and message routing
├── docs/
│   └── ABC/
│       └── fees.md         # Example institute documents
├── institutes.json         # College name, code, knowledge source, optional phone mappings
├── students.json           # Empty initial seed only; never commit real student data
├── public/
│   ├── admin.html          # Admin page at /admin
│   ├── workspace.html     # Private spreadsheet mapping page at /workspace
│   └── index.html
├── netlify.toml            # included_files = ["docs/**"]
├── package.json
├── .env copy.example
└── .gitignore
```

## Environment variables

Keys are never written in code. Set them in **Netlify → Site configuration → Environment variables**:

| Variable          | Required? | Description |
|-------------------|-----------|-------------|
| `GEMINI_API_KEY`  | yes       | API key from Google AI Studio |
| `WHATSAPP_TOKEN`  | yes       | Meta access token (temporary for testing; a System User's permanent token for production) |
| `PHONE_NUMBER_ID` | yes       | Phone Number ID of the default/fallback sender (the numeric ID from the Meta WhatsApp API, not the phone number) |
| `VERIFY_TOKEN`    | yes       | Any random string you choose; enter the same value in Meta's webhook setup |
| `SUPER_ADMIN_USER` | optional | Super-admin username; default `admin` |
| `SUPER_ADMIN_PASSWORD` | yes (recommended) | Strong super-admin password. Legacy `ADMIN_PASSWORD` is accepted if this is unset. |
| `ADMIN_PASSWORD` | legacy | Older setup's super-admin password; migrate to `SUPER_ADMIN_PASSWORD`. |
| `WHATSAPP_DISPLAY_NUMBER` | yes | Default/fallback WhatsApp number with country code, e.g. `919876543210`; must match the number linked to `PHONE_NUMBER_ID` |
| `APP_SECRET`      | optional | Meta App Secret. When set, every POST's `X-Hub-Signature-256` is verified (always set it in production) |
| `GEMINI_MODEL`    | optional | Default: `gemini-3.5-flash-lite` |
| `GRAPH_API_VERSION` | optional | Default: `v23.0` |
| `GOOGLE_DRIVE_CLIENT_ID` | optional | OAuth client for the read-only bot integration and workspace account connections |
| `GOOGLE_DRIVE_CLIENT_SECRET` | optional | OAuth client secret; keep server-side only |
| `GOOGLE_DRIVE_REFRESH_TOKEN` | optional | Refresh token for the Google account authorized to read the shared folder |
| `WORKSPACE_TOKEN_ENCRYPTION_KEY` | for workspace Drive | Base64-encoded random 32-byte key used to encrypt each user's Google refresh token in storage |
| `RAG_INDEX_URL` | optional | HTTPS URL of the deployed Cloudflare Worker that searches the D1 text index |
| `RAG_INDEX_TOKEN` | optional | Shared bearer token set as a secret in both Cloudflare and Netlify |

Super admins can override the default WhatsApp number per institute from **`/admin` → Institute admin**. Set both the school's number (with country code) and its **Meta WhatsApp Cloud API Phone Number ID**. The number must already be registered in the same Meta WhatsApp setup, and its webhook must deliver messages to this app; the configured `WHATSAPP_TOKEN` must be allowed to send from it. The institute's public page uses the saved number, and replies use its saved Phone Number ID. Clearing both fields returns that institute to the default environment-variable settings.

### Google Drive knowledge source

The DBIT folder `1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO` is mapped to `DBIT`, and the Narayana folder `14B5a5oI-yZ3UWsw44u5AhnkY86TfkCXU` is mapped to `NARAYANA`. Without the optional D1 index, the bot reads from each mapped folder at answer time. With D1 configured, it searches indexed text first and falls back to live Drive reading when there are no matches or the index is unavailable. The index stores extracted text chunks and Drive source links, not original files. New or updated Drive content appears after a manual or daily index sync.

To enable Drive reading:

1. Step-by-step guide: [docs/GOOGLE_DRIVE_SETUP.md](docs/GOOGLE_DRIVE_SETUP.md). In Google Cloud Console, enable the Google Drive API and configure an OAuth client. Authorize a Google account that has access to the approved folder using the narrow `https://www.googleapis.com/auth/drive.readonly` scope; obtain a refresh token. The authorized account must be able to access the folder and any nested folders.
2. Set `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, and `GOOGLE_DRIVE_REFRESH_TOKEN` in Netlify environment variables (or local `.env`). Never put these credentials in GitHub or browser code. Redeploy after setting production variables.
3. In `/admin` → Google Drive, select an institute and paste its folder URL or ID, then check the organization's read-only authorization and save. This saves the mapping under that institute's code, not its folder name. To onboard a new institute, first add it under Institute admin, then select its code in Google Drive settings and map its approved folder. Folder access must be explicitly authorized by the organization. Repository mappings are configuration only; they do not grant Google access by themselves.

### Institute spreadsheet workspace

The separate `/workspace` page lets institute users map two spreadsheets without giving them access to `/admin`:

1. A super admin provisions a user with the **Spreadsheet workspace user** role in `/admin` → Accreditation access. Give each user their own username and strong password. Workspace users are blocked from signing in to the admin API.
2. Configure `GOOGLE_DRIVE_CLIENT_ID` and `GOOGLE_DRIVE_CLIENT_SECRET` for the Google OAuth web application. Add the exact production callback URL `https://<your-site>/.netlify/functions/workspace?action=oauth-callback` to its authorized redirect URIs, and enable the Google Drive API. The existing institute Drive parent folder mapping must be configured by the super admin, and the Google accounts used by staff must have access to that folder.
3. Generate a separate encryption key with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"` and set it as `WORKSPACE_TOKEN_ENCRYPTION_KEY` in Netlify. Keep it private and stable: changing it requires every user to reconnect Google Drive. Set the same variable in local `.env` for local testing.
4. The user signs in at `/workspace`, connects their own Google account, and picks input and output subfolders inside the institute's configured parent. The workspace OAuth grant requests Google Drive read/write access for that account so the user can read existing spreadsheets, save generated files, and move only this app's generated files to Drive Trash.
5. Select an `.xlsx` or Google Sheets source file and a destination file from the input folder. The mapping assistant receives only worksheet names, headers, and the user's instruction—not spreadsheet rows. Review or edit its key/column mapping, inspect the row-match counts and sample values, and explicitly confirm before creating an output `.xlsx` in the output folder. Processing is limited to 12 MB per input, 25,000 data rows, and 200 columns per worksheet.
6. Chat instructions, mapping, counts, and generated-file references are private to the creating user and saved in Netlify Blobs (or `.local-data` locally). Preview sample values are not persisted. Output workbooks remain in Drive; deleting a chat moves its tracked generated output file(s) to Drive Trash and keeps the original spreadsheets. If any output cannot be trashed, the chat is retained so the user can retry.

The existing global `GOOGLE_DRIVE_REFRESH_TOKEN` remains for the read-only knowledge-index and WhatsApp-answer integration; workspace connections use separately encrypted, per-user refresh tokens.

Google may require the OAuth consent screen to be published and the broad Drive scope to be verified before accounts outside the developer/test-user list can connect. Complete Google's applicable OAuth verification and Drive API policy requirements before inviting institute users.

Each Drive scan visits at most 25 folders and lists at most 250 supported files. Live answer-time reads process up to 12 relevant/recent files; index syncs extract supported text files within per-file and total byte limits. Files detected as possibly containing personal data are excluded from the index. Supported formats include Google Docs, Google Sheets, PDF, DOCX, XLSX, TXT, Markdown, and CSV. Text-based PDFs are indexed; scanned PDFs and images remain available through the live Drive fallback. Other file types, legacy DOC/XLS files, and oversized files are skipped or reported in function logs. The Drive API may still enforce its own quotas and availability limits.

### Optional Cloudflare D1 text index

This section is a reusable operator guide for setting up the D1 index for this bot or a separate copy of the project. Cloudflare’s dashboard and CLI labels can change; the linked official guides are useful if a screen differs.

The index uses SQLite FTS5 full-text search with BM25 ranking. It is keyword retrieval, not vector/embedding search. It stores extracted text chunks and Drive source links, not original Drive files.

#### Setup steps

1. **Create or sign in to a Cloudflare account.** Open [Cloudflare sign up](https://dash.cloudflare.com/sign-up/workers-and-pages) or [sign in](https://dash.cloudflare.com/login). Open the [D1 SQL database page](https://dash.cloudflare.com/?to=/:account/workers/d1), select the right Cloudflare account, choose **Create Database**, and name it `whatsapp-docs-rag`. Copy its Database ID; it is an identifier, not a password. Cloudflare’s [D1 getting started guide](https://developers.cloudflare.com/d1/get-started/) has current dashboard instructions.
2. **Connect this Worker configuration to that database.** Open `cloudflare/wrangler.jsonc`. For a new project, replace the example `database_id` with the ID of the database just created. Keep `database_name` as `whatsapp-docs-rag` and `binding` as `DB`; the Worker uses that binding as `env.DB`. In PowerShell, go to the `cloudflare` folder and sign in to Wrangler:
   ```powershell
   cd "C:\path\to\whatsapp-docs-bot\cloudflare"
   npx wrangler login
   ```
   Use the actual project path on your computer. The login opens Cloudflare in a browser; approve access to the intended account.
3. **Create the search table.** From the same `cloudflare` folder, run:
   ```powershell
   npx wrangler d1 migrations apply whatsapp-docs-rag --remote
   ```
   Confirm the migration if prompted. A successful result lists `0001_rag_chunks.sql` with status `✅`.
4. **Create one strong token and set it in Cloudflare.** Generate a 32-byte random token in PowerShell:
   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```
   Copy the random output line only, and keep it private temporarily (for example in a password manager). Do not copy the command or the PowerShell prompt. Set that exact token as a Worker secret:
   ```powershell
   npx wrangler secret put RAG_INDEX_TOKEN
   ```
   At **Enter a secret value**, paste the random token and press Enter. Wrangler intentionally displays masking characters instead of the token. If Wrangler asks to create the Worker, confirm; the deploy step below uploads the project code. Never put the token in source code, GitHub, screenshots, or chat.
5. **Deploy the Cloudflare Worker.** Still in the `cloudflare` folder, run:
   ```powershell
   npx wrangler deploy
   ```
   Copy the HTTPS `.workers.dev` URL printed by Wrangler. Test it by opening `<worker-url>/health`; the response should be `{"ok":true}`. Do not add `/health` to the URL saved in Netlify.
6. **Configure Netlify with the Worker address and the same token.** In **Netlify → your site → Project configuration → Environment variables**, create:

   | Key | Value |
   |---|---|
   | `RAG_INDEX_URL` | The Worker HTTPS URL printed by Wrangler, without `/health` |
   | `RAG_INDEX_TOKEN` | The exact same random token set in Cloudflare |

   For `RAG_INDEX_TOKEN`, enable **Contains secret values**. Choose **Same value for all deploy contexts** unless the project has a deliberate environment-separation policy. Paste the token value, not the Wrangler command. If the token is lost, generate a new one and update it in both Cloudflare and Netlify. Netlify’s secret field may be masked.
7. **Deploy the chatbot and sync an institute.** Push the code to the connected GitHub repository (or trigger a deploy in Netlify) and wait for the production deploy to finish. Confirm the existing Google Drive OAuth variables are configured. Open the production site’s `/admin` → **Google Drive**, select an institute with an authorized folder, and click **Sync search index now**. The first sync runs in a Netlify background function. Check Netlify function logs for completion and skipped-file counts. Later syncs are queued daily at 05:00 UTC.
8. **Verify the experience.** Ask the chatbot a question whose answer is present in the synced Drive folder. The index is used first when matching text is found; if the index is empty, unavailable, or has no matches, the bot falls back to live Drive reading. A failed/incomplete sync keeps the prior index rather than replacing it with partial content.

#### How the values and services map to each other

| Value / setting | Set in | Connects to | Purpose |
|---|---|---|---|
| `database_name: "whatsapp-docs-rag"` | `cloudflare/wrangler.jsonc` | D1 database named `whatsapp-docs-rag` | Identifies the database Wrangler manages and applies migrations to. |
| `database_id` | `cloudflare/wrangler.jsonc` | The D1 Database ID from Cloudflare | Tells this Worker which specific D1 database to bind. Each separate project/database has its own ID. |
| `binding: "DB"` | `cloudflare/wrangler.jsonc` | `env.DB` in `cloudflare/worker.mjs` | Gives Worker code access to D1 queries and batches. |
| `RAG_INDEX_URL` | Netlify environment variables | Deployed Worker URL | Tells Netlify where to send authenticated `/sync`, `/search`, and `/clear` requests. Use HTTPS and omit `/health`. |
| `RAG_INDEX_TOKEN` | Cloudflare Worker secret **and** Netlify secret environment variable | `Authorization: Bearer ...` | Shared private credential; both values must match. It is not the database ID or a command. |
| Institute code, e.g. `DBIT` | `/admin` institute and Drive mapping | `college_code` stored with each indexed chunk | Keeps each institute’s index results separate. |
| Drive folder ID | `/admin` → Google Drive | `folder_id` stored with each indexed chunk | Scopes sync, search, and clear operations to that institute’s approved Drive source. |

#### Request and data flow

```mermaid
flowchart LR
    Drive["Authorized Google Drive folder"]
    Admin["/admin institute mapping<br/>collegeCode + folderId"]
    Sync["Netlify background sync<br/>Drive OAuth read + text extraction"]
    Vars["Netlify environment<br/>RAG_INDEX_URL + RAG_INDEX_TOKEN"]
    Worker["Cloudflare Worker<br/>/sync and /search"]
    Binding["Worker binding DB<br/>database_id → D1 database"]
    D1["Cloudflare D1<br/>FTS5 text chunks + source links"]
    Question["WhatsApp question"]
    Gemini["Netlify answer flow"]
    Fallback["Live Google Drive fallback"]

    Admin --> Sync
    Drive --> Sync
    Sync --> Vars
    Vars -->|"HTTPS + bearer token"| Worker
    Worker --> Binding
    Binding --> D1
    Question --> Gemini
    Gemini -->|"collegeCode + folderId"| Vars
    Vars -->|"POST /search"| Worker
    Worker --> Binding
    D1 -->|"ranked matching chunks"| Worker
    Worker --> Gemini
    Gemini -->|"no matches or index unavailable"| Fallback
    Drive --> Fallback
```

In short: Drive remains the source of truth; Netlify reads approved text during sync; the Worker uses its `DB` binding to write/search D1; and Netlify includes the top matching chunks and original Drive links in the Gemini prompt. The token authorizes the Netlify-to-Worker connection, while the institute code and folder ID keep institute data separated. If D1 is not configured, the chatbot continues to use live Drive reads.

## Deploy steps

### 1. Push to GitHub

```bash
cd whatsapp-docs-bot
git init
git add .
git commit -m "Initial commit"
git branch -M main
git remote add origin https://github.com/<your-username>/whatsapp-docs-bot.git
git push -u origin main
```

### 2. Create the Netlify site

1. [app.netlify.com](https://app.netlify.com) → **Add new site → Import an existing project → GitHub** → choose this repo.
2. Build settings are read from `netlify.toml` automatically (publish: `public`, functions: `netlify/functions`). Leave the build command empty.
3. Add the variables above under **Site configuration → Environment variables**. Never write the admin password into source files.
4. Run **Deploys → Trigger deploy → Deploy site** (a redeploy is required after adding env vars).
5. Note the site URL, e.g. `https://your-site.netlify.app`. The webhook URL is `https://your-site.netlify.app/webhook`.

Check: open this in a browser:
```
https://your-site.netlify.app/webhook?hub.mode=subscribe&hub.verify_token=<VERIFY_TOKEN>&hub.challenge=12345
```
The response should be `12345`.

### 3. Gemini API key

1. Go to [aistudio.google.com/apikey](https://aistudio.google.com/apikey) → **Create API key**.
2. Add the key in Netlify as `GEMINI_API_KEY`.

## Meta WhatsApp webhook setup (with a test number)

1. [developers.facebook.com/apps](https://developers.facebook.com/apps) → **Create App** → choose **WhatsApp** as the use case (or "Other → Business").
2. In the app dashboard, open **WhatsApp → API Setup**:
   - Meta provides a **test phone number**. Copy its **Phone number ID** → `PHONE_NUMBER_ID`.
   - Copy the **Temporary access token** → `WHATSAPP_TOKEN` (it expires in 24 hours; see below).
   - Add your WhatsApp number under **"To"** and verify it with the OTP. The test number can only message these verified numbers (up to 5).
3. **WhatsApp → Configuration → Webhook → Edit**:
   - **Callback URL:** `https://your-site.netlify.app/webhook`
   - **Verify token:** the same string you set in `VERIFY_TOKEN`
   - Click **Verify and save**. If it fails, run the browser check above first.
4. On the same page, go to **Webhook fields → `messages` → Subscribe**. If you skip this, messages will never reach the webhook.
5. (Recommended) Copy **App settings → Basic → App secret**, add it in Netlify as `APP_SECRET`, and redeploy.
6. **Test:** send a WhatsApp message from your verified number to the Meta test number, for example:
   - `ABC Class 10 ki fees kitni hai?`
   - `What is the late fee?`
   - `क्या sibling discount मिलता है?`
   - `Hostel hai kya?` → this isn't in the docs, so the reply should ask the user to contact the office.

### Permanent token (for production)

The temporary token expires daily. To get a permanent token:
**Business Settings → Users → System users → Add** (Admin) → choose your app under **Add assets** → **Generate new token** → grant the `whatsapp_business_messaging` and `whatsapp_business_management` permissions. Put this token in `WHATSAPP_TOKEN`.

## Updating docs

- After deploying to Netlify, open `https://your-site.netlify.app/admin` and sign in with the super-admin credentials.
- Under **Add an institute**, enter a name and a unique short code (2–12 letters/numbers, e.g. `ABC` or `NIS`).
- Select that code and upload `.md` / `.txt` documents. The public page opens at the lowercase code, e.g. `/abc`.
- The WhatsApp button opens a chat with `WHATSAPP_DISPLAY_NUMBER` and prefills the code. The user still has to press Send.
- In a demo, all institute pages can share one WhatsApp number; the short codes keep each institute's documents separate. If you later need separate live numbers, each number needs its own Meta routing setup.
- If the first message has no code, the bot asks for one. A later message with a valid code switches the institute.
- In production, institute config, uploaded docs, sender mappings and admin sessions are persisted in Netlify Blobs. With local `netlify dev`, config lives in `institutes.json`, docs in `docs/<CODE>/`, and sender/session data in `.local-data/`.
- To add seed documents through Git, put `.md` / `.txt` files in the college's `knowledgeSource` folder and add the code/name/source to `institutes.json`. Adding a new college requires no code changes.
- Each college in `institutes.json` has the shape `{ "code": "DBIT", "name": "...", "knowledgeSource": "docs/DBIT" }`. Add an optional `"META_PHONE_NUMBER_ID": "DBIT"` mapping in the `phoneNumberIds` object; when matching Meta webhook metadata arrives, that college becomes the default. A message with an explicit code overrides this default.
- Files with clear headings and bullet points produce better answers. Always include office contact details in at least one file.
- The context limit is about 200,000 characters per institute (`MAX_DOCS_CHARS`).

## Importing knowledge from a website

1. Sign in to `/admin` and open **Documents → Import from website**. Choose the college, enter its public website URL, and start with `10` pages for a first test.
2. Tick the confirmation checkbox only if that college has given permission, then click **Start import**. The import stays on that domain and its subdomains, follows robots.txt, skips login pages, forms, media and external links, and waits at least one second between requests.
3. PDF, `.docx` and `.xlsx` files can be included alongside HTML pages (up to 12 MiB per resource). Scanned PDFs and pages that may contain personal data are not published; they are flagged for review. The importer doesn't accept legacy `DOC`/`XLS` formats.
4. All results land in **Pending review** first. Check the source and the converted Markdown, fix the Markdown if needed, then click **Approve & Publish**. The bot only uses approved, non-expired Markdown. Re-sync stores changed pages as new pending versions; older versions can be restored.
5. A weekly re-sync runs Mondays at 03:00 UTC, only if the super admin enables it. As with every re-sync, changed content is never published without review.

**DBIT test:** if Don Bosco Institute of Technology has permitted website import, choose DBIT in `/admin` and start with `https://www.dbit.in` and max pages `10`. Watch pages/errors in the progress view, preview the pending items, and approve only correct general-information pages. The `www.dbit.in` crawl doesn't start automatically; it must be started from the admin page. Don't run the import without permission.

### Live website answers (without saving imported pages)

Super admins can configure up to three permission-confirmed public URLs in **Documents → Read live websites when answering**. On each question, the bot fetches each configured homepage plus at most one question-relevant linked page or file. The fetched content is held only for that answer and is not saved to the imported-documents store. Existing uploaded and approved documents remain available as usual. The reader respects robots.txt, blocks private-network hosts and external domains, and has per-request size/time limits. If a site is unavailable or blocks access, the bot can still answer from its saved documents.

Live reading extracts text from HTML, text-based PDFs, Word and Excel files; relevant linked images and scanned PDFs are sent to Gemini as image/PDF input. It does not read every asset on the site, and pages requiring login, blocked by robots.txt, or outside the configured site's domain are not fetched. For stable answers or review/audit history, use the separate **Import from website** workflow instead; imported pages are stored and require approval before use.

## Accreditation readiness (Phase 9)

The admin page includes a framework-neutral accreditation workspace for recording institution data once and mapping it to versioned NAAC, NBA, NIRF, or AQAR drafts. Records have college and academic-year scopes, remain pending until reviewed, and only approved, non-superseded records contribute to readiness or exports. Starter mappings are drafts, not official interpretations: verify every mapping and template against the current issuing body's official material before relying on a report.

### Roles and access

- The environment-configured super admin can access all colleges, edit framework mappings, and create, reset, or disable scoped accounts.
- `college_admin` and `iqac_coordinator` accounts can edit records, review evidence, and generate exports for their assigned college only.
- `viewer` accounts have read-only access for their assigned college.
- `staff` accounts can submit evidence from their assigned WhatsApp number; they cannot browse or edit accreditation records in the admin API. A staff account must be enabled and have its WhatsApp phone number assigned by the super admin.
- Non-super-admin requests naming another college are rejected. Admin sessions expire after 8 hours; scoped accounts are locked for 15 minutes after five incorrect passwords. Passwords are stored as salted scrypt hashes.

### Data and evidence workflow

1. Sign in at `/admin` using the super-admin username/password. Configure `SUPER_ADMIN_USER` and `SUPER_ADMIN_PASSWORD` in Netlify (or local `.env`) and redeploy/restart after changing them.
2. Select the college and academic year, add a neutral record (or import an `.xlsx` workbook with `entity_type`, `academic_year`, and data-field headers), and save it as pending.
3. Upload PDF/JPEG/PNG/WebP evidence. New uploads are pending and treated as potentially containing student personal data until a reviewer checks the box during review. Evidence marked personal is excluded from ZIP exports by default; only a deliberately configured super-admin mapping can opt in.
4. Approve records and evidence only after validation. Select a framework version to review readiness gaps; generate a workbook, evidence ZIP, and clearly marked draft narrative when ready.
5. To add institution users, open **Accreditation access** as super admin, choose the role and college, and set a password of at least 12 characters. Staff accounts additionally require a WhatsApp number; staff should send a PDF/image with an event caption to the configured bot number.

Accreditation records, evidence files, user accounts, framework mappings, exports, and audit events use a dedicated Netlify Blobs store in production and `.local-data/accreditation/` when running locally. Each record/evidence item carries a `college_code` and `academic_year` where applicable. Audit entries record actors/actions and IDs, not record contents or uploaded media. Excel, ZIP, and narrative outputs are versioned in the same store. Only approved evidence is considered, and student-personal evidence is excluded by default.

### Phase 9 tests

Run `npm test` for the accreditation tests, including versioned framework reuse, missing-evidence readiness, approved-only report values, unknown WhatsApp sender rejection, college scope enforcement, and viewer write denial. The tests use local storage and do not send WhatsApp messages or crawl a live college website.

## Admission leads and FAQ analytics (Phase 10)

The WhatsApp bot answers an admission/fees/courses question first, then offers prospective users an opt-in lead form with WhatsApp buttons. The form asks consent before collecting details, then asks one field per message; optional fields accept `skip`. It records the source (`QR` for a prefilled code-only college selection, otherwise `direct`), college, first anonymized question, details, status, notes, assignee, and timestamps in the `whatsapp-docs-admission` Netlify Blobs store. A repeat enquiry from the same number updates the existing lead rather than prompting again. A user can send `STOP` to opt out. Admission-team contact notifications are not configured in this phase.

Configure up to 10 branch choices per college in `institutes.json` (`branches` array) or enter them one per line when saving that college in `/admin`. The DBIT seed includes the four B.Tech branches listed in its current project knowledge. WhatsApp branch choices are sent as a list; status/exam choices use buttons.

The **Admission Leads** dashboard is available to `super_admin` and `college_admin` only. It supports college scope, branch/status/date/score/search filters, today/week/total counters, branch counts, status and notes updates, assignment to active staff for that college, and filtered Excel export. The **Insights** dashboard shows topic and question trends, unanswered question groups, daily messages, pseudonymous unique-user counts, language split, peak hour, and the admission funnel. Insight reports export to Excel; **Print / Save PDF** uses the browser print dialog. `viewer` and `iqac_coordinator` can see aggregate insights only; they cannot access lead records.

Question logs contain the college code, topic, language, answered flag, time, a masked phone, a hashed/pseudonymous user key, and a short sanitized question. They do not store the full sender number; email, phone, self-introduced names, and common student-ID patterns are redacted. When an unanswered response directs the user to the office, it is marked unanswered. **Add answer** creates a pending-review FAQ document; the bot cannot use it until an authorized editor approves it in Documents.

Admission leads themselves are not sent to Gemini. The certificate-request feature below uses a separate sender-bound student store; it does not change the prospective-user flow for general Q&A or admission leads. In local development data is stored under `.local-data/admission/`; in production lead and analytics records use Netlify Blobs.

Run `npm test` to test the consent-first lead flow, duplicate lead update, STOP handling, privacy-reduced unanswered analytics, role access, and webhook follow-up buttons. For a live check, deploy with Meta interactive messages enabled, ask an admission/fees question, verify the answer arrives before the opt-in buttons, complete the consent and lead steps, then inspect `/admin` as a college admin. Submit a second enquiry from the same WhatsApp number and confirm it is not asked again. Use a viewer account to verify insights are visible but Admission Leads is not.

## Certificate requests (Phase 11)

Certificate requests are configured separately for each college and are **off by default**. In `/admin`, a `super_admin` or that college's `college_admin` selects the college, uploads an `.xlsx` roster, and explicitly enables requests. The workbook must include `roll_no`, `dob` in `YYYY-MM-DD`, `name`, and `mobile`; optional headers include `branch`, `current_year`, `father_mobile`, and `mother_mobile`. Rows can list parent mobiles to allow a parent/shared number to verify only students linked to that number. Keep real student records out of `students.json` and source control. The seed file is empty; roster records and verification state use Netlify Blobs in production and `.local-data/college-services/` in local development.

Students message `certificate` on the college's WhatsApp chat, consent to processing, and enter their roll number and date of birth. Both values must match a record linked to the webhook sender's phone number; the bot never searches by a typed phone or exposes another student's details to Gemini. A successful verification lasts 15 minutes. Three incorrect roll/DOB matches cause a 30-minute lockout. The student can select a certificate type, state the purpose, and receive a ticket. `status <TICKET>` requires the same sender-bound verification and only returns that student's own ticket. Certificate admins can review requests, move them through `New → In process → Ready → Collected` (or `Rejected`), and add remarks. Status updates are saved before a WhatsApp notification is attempted. `viewer` accounts may read scoped requests but cannot change statuses or import rosters.

For a local test, create a disposable `.xlsx` with a test WhatsApp number you control, import it from `/admin`, enable certificate requests, and message `certificate` from that exact number. Verify the consent buttons, roll/DOB checks, sibling-linked record selection, ticket creation, status lookup, lockout, and expiry. Never use real student data in automated tests or commit it to the repository.

### Scholarship information

Scholarship information has an independent per-college ON/OFF setting in `/admin`, using the same college-scoped student roster. A `super_admin` or that college's `college_admin` can add, edit, deactivate, or delete schemes with a name, eligibility notes, and required-document list. Scheme data is stored in Netlify Blobs in production and `.local-data/college-services/` locally. `viewer` can read configured schemes but cannot edit them.

Students message `scholarships` or choose Scholarships from the WhatsApp services menu. The bot checks that the sender's number is linked to a student, asks for consent, then requires a matching roll number and date of birth unless that sender already has an active verified session. The session expires after 15 minutes and shares the existing 3-attempt/30-minute lockout. Only active schemes are shown; the bot lists eligibility and required documents directly and does not submit applications or collect scholarship documents.

For a test, add a temporary scheme in `/admin`, enable scholarship information for the test college, and message `scholarships` from the linked test number. Verify consent, sender-bound roll/DOB verification, scheme list/details, and that an unregistered number is directed to the college office. Turn the switch off and confirm the WhatsApp flow no longer returns scheme data.

### Placement notices

Placement notices also have an independent, default-off college switch in `/admin`. `super_admin` and the matching `college_admin` can add, edit, deactivate, or delete notices with company, role, eligibility, an optional deadline, and an optional HTTPS application link. Expired notices and inactive notices are not shown to students. Notice data is stored in Netlify Blobs in production and `.local-data/college-services/` locally. `viewer` can read notices but cannot manage them.

Students message `placements` or choose Placements from the WhatsApp services menu. The bot checks the sender's roster linkage, obtains service-specific consent, and requires roll number plus DOB unless the sender has an active verified session. The shared verification expires after 15 minutes; three incorrect matches lock the sender for 30 minutes. WhatsApp lists page through active notices and show each selected notice's eligibility, deadline, and application link. The bot does not submit applications.

For a test, add a temporary notice in `/admin`, enable placements, and message `placements` from a linked test number. Verify consent, roll/DOB verification, notice details, deadline and link display, expiry filtering, unregistered-number handling, and that the feature switch disables placement data.

## Answer behavior

- Gemini is instructed to answer directly in the user's language (English, Hindi or Hinglish), avoid repeating greetings, and never mention the college's documents/files.
- Markdown headings and emphasis markers are stripped; `-`, `+`, `*` list markers become clean WhatsApp bullets; `B.Tech.` is changed to `B.Tech`.
- If fee or contact details aren't available, the bot doesn't guess and suggests contacting the office. Unrelated questions are politely declined, and the bot lists the college-related topics it can help with.

## Local testing

```powershell
if (-not (Test-Path .env)) { Copy-Item '.env copy.example' .env }
```

Also fill in `SUPER_ADMIN_PASSWORD` and `WHATSAPP_DISPLAY_NUMBER` in `.env`; keep the admin password strong and unique.

```powershell
npm install
netlify dev            # Netlify CLI installed globally
```

To let Meta reach your local server, use `netlify dev --live` or a tunnel such as ngrok. You can also test directly with curl (this tries to send a real WhatsApp reply when `APP_SECRET` is not set):

```bash
curl -X POST http://localhost:8888/webhook -H "Content-Type: application/json" -d '{
  "entry":[{"changes":[{"value":{"messages":[{"id":"test1","from":"91XXXXXXXXXX","type":"text","text":{"body":"ABC Class 10 ki fees?"}}]}}]}]
}'
```

### Test steps for changes

1. Run `npm test`. It covers college-code switching, sender selection reuse, Phone Number ID fallback, Markdown conversion, the one-time greeting, and website-import crawler/review-safety tests.
2. Run `netlify dev` and open `http://localhost:8888/test-chat`. Choose DBIT and ask about fees; then add a new college/doc from the admin page and test it the same way.
3. For the WhatsApp link/QR flow, copy the college's `wa.me` link from the admin page. Open it on a phone, send the prefilled code, then send a follow-up question without the code. Send another college's code to check switching.
4. To check optional number routing, add a test Phone Number ID to `phoneNumberIds` in `institutes.json` and send a message without a code. Deploy config changes for production; the admin-uploaded registry persists in Blobs.
5. Check every answer: the welcome appears once in the first reply and not after; no facts from another college's documents; no guessed fees or contact details.
6. The website importer's mocked sample-site, robots blocking, PDF text extraction, duplicate suppression, unapproved-document exclusion and re-sync tests also run with `npm test`. No real DBIT crawl is needed.

## Troubleshooting

| Problem | Likely cause |
|---------|--------------|
| Webhook verification fails | `VERIFY_TOKEN` mismatch, or no redeploy after setting env vars |
| Messages arrive but there's no reply | Check Netlify → Functions → `webhook` → Logs. Common causes: expired token, wrong `PHONE_NUMBER_ID`, or the sender isn't in the test recipients |
| `(#131030) Recipient phone number not in allowed list` | Add and verify the number under "To" in API Setup |
| Bot asks for the institute code every time | Send a valid code in the first message, or use the WhatsApp button on the public institute page |
| Docs from the wrong institute appear | Switch by sending the correct code; each code's docs are kept separate in `docs/<CODE>/` or under that code's Blob prefix |
| Can't sign in to the admin page | Set `SUPER_ADMIN_PASSWORD` in the Netlify environment and redeploy |
| `401 Invalid signature` | `APP_SECRET` is wrong |
| Google Drive answers fail | See [docs/GOOGLE_DRIVE_SETUP.md](docs/GOOGLE_DRIVE_SETUP.md#part-7-check-that-it-works) |

**Note:** Netlify synchronous functions have a default timeout of 10 seconds. Flash-Lite usually answers in 1–3 seconds. Meta sometimes resends the same event, so the function skips duplicate events by message ID (best-effort per warm instance).
