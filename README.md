# WhatsApp Docs Bot

अलग-अलग institutes के documents से जवाब देने वाला WhatsApp chatbot। हर institute का अपना short code और documents होते हैं; user की institute selection sender के साथ याद रखी जाती है।

- **Hosting:** Netlify (GitHub repo से auto-deploy)
- **Webhook:** Netlify Function `netlify/functions/webhook.mjs` → `/webhook`
- **AI:** Gemini 3.5 Flash-Lite (REST API, कोई npm package नहीं)
- **WhatsApp:** Meta WhatsApp Cloud API

## यह कैसे काम करता है

1. **GET `/webhook`**: Meta verification। `hub.verify_token` को `VERIFY_TOKEN` से मिलाता है, सही हो तो `hub.challenge` लौटाता है।
2. नया WhatsApp sender message में college code (जैसे `DBIT`) भेजता है। Bot उस sender के लिए code Netlify Blobs में याद रखता है और उसी college के knowledge source से जवाब देता है।
3. बाद के messages में code की ज़रूरत नहीं। किसी दूसरे known code से उसी sender का college बदला जा सकता है।
4. हर college की public page (`/<CODE>`, जैसे `/dbit`) पर shared WhatsApp number का button है; button code को prefill करता है। Admin page direct `wa.me` link भी देता है, जिसे QR code के रूप में share किया जा सकता है।
5. Unknown sender को available college codes भेजे जाते हैं। Optional `phoneNumberIds` mapping अलग WhatsApp Phone Number IDs को default college दे सकती है।
6. पहली successful college reply में एक छोटा welcome message आता है। उसी sender को बाद के replies में greeting दोबारा नहीं दी जाती।
7. जवाब केवल चुने हुए college के knowledge source से बनता है; unsupported facts पर जवाब guess नहीं करता और office से संपर्क करने को कहता है।

Text के अलावा कुछ और (image, voice वग़ैरह) आए तो bot text में सवाल लिखने को कहता है। Delivery/read status वाले events को सिर्फ़ acknowledge किया जाता है।

## Project structure

```
whatsapp-docs-bot/
├── netlify/
│   └── functions/
│       ├── admin.mjs       # Password-protected institute/document API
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
│   └── index.html
├── netlify.toml            # included_files = ["docs/**"]
├── package.json
├── .env copy.example
└── .gitignore
```

## Environment variables

Keys code में नहीं लिखी जातीं। इन्हें **Netlify → Site configuration → Environment variables** में डालें:

| Variable          | ज़रूरी?  | क्या है |
|-------------------|----------|---------|
| `GEMINI_API_KEY`  | हाँ      | Google AI Studio की API key |
| `WHATSAPP_TOKEN`  | हाँ      | Meta access token (test के लिए temporary, production के लिए System User का permanent token) |
| `PHONE_NUMBER_ID` | हाँ      | Default/fallback sender का Phone Number ID (Meta WhatsApp API का numeric ID, phone number नहीं) |
| `VERIFY_TOKEN`    | हाँ      | अपनी पसंद का कोई random string; Meta webhook setup में यही डालना है |
| `SUPER_ADMIN_USER` | optional | Super-admin username; default `admin` |
| `SUPER_ADMIN_PASSWORD` | हाँ (recommended) | Strong super-admin password. Legacy `ADMIN_PASSWORD` is accepted if this is unset. |
| `ADMIN_PASSWORD` | legacy | Older setup's super-admin password; migrate to `SUPER_ADMIN_PASSWORD`. |
| `WHATSAPP_DISPLAY_NUMBER` | हाँ | Default/fallback WhatsApp number, country code समेत, जैसे `919876543210`; यह `PHONE_NUMBER_ID` से जुड़े नंबर से match होना चाहिए |
| `APP_SECRET`      | optional | Meta App Secret। डालने पर हर POST का `X-Hub-Signature-256` check होता है (production में ज़रूर डालें) |
| `GEMINI_MODEL`    | optional | Default: `gemini-3.5-flash-lite` |
| `GRAPH_API_VERSION` | optional | Default: `v23.0` |
| `GOOGLE_DRIVE_CLIENT_ID` | optional | OAuth client ID for read-only access to approved Drive folders |
| `GOOGLE_DRIVE_CLIENT_SECRET` | optional | OAuth client secret; keep server-side only |
| `GOOGLE_DRIVE_REFRESH_TOKEN` | optional | Refresh token for the Google account authorized to read the shared folder |

Super admins can override the default WhatsApp number per institute from **`/admin` → Institute admin**. Set both the school's number (with country code) and its **Meta WhatsApp Cloud API Phone Number ID**. The number must already be registered in the same Meta WhatsApp setup, and its webhook must deliver messages to this app; the configured `WHATSAPP_TOKEN` must be allowed to send from it. The institute's public page uses the saved number, and replies use its saved Phone Number ID. Clearing both fields returns that institute to the default environment-variable settings.

### Google Drive knowledge source

The DBIT folder `1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO` is mapped to `DBIT`, and the Narayana folder `14B5a5oI-yZ3UWsw44u5AhnkY86TfkCXU` is mapped to `NARAYANA`. The bot reads from each mapped folder at answer time, so newly added or updated files are available without committing Markdown or redeploying. This is read-only and does not copy files into the app's document store.

To enable Drive reading:

1. In Google Cloud Console, enable the Google Drive API and configure an OAuth client. Authorize a Google account that has access to the approved folder using the narrow `https://www.googleapis.com/auth/drive.readonly` scope; obtain a refresh token. The authorized account must be able to access the folder and any nested folders.
2. Set `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, and `GOOGLE_DRIVE_REFRESH_TOKEN` in Netlify environment variables (or local `.env`). Never put these credentials in GitHub or browser code. Redeploy after setting production variables.
3. In `/admin` → Google Drive, select an institute and paste its folder URL or ID, then check the organization's read-only authorization and save. This saves the mapping under that institute's code, not its folder name. To onboard a new institute, first add it under Institute admin, then select its code in Google Drive settings and map its approved folder. Folder access must be explicitly authorized by the organization. Repository mappings are configuration only; they do not grant Google access by themselves.

Each answer-time read scans at most 25 folders, lists at most 50 supported files, and processes up to 12 relevant/recent files with per-file and total byte limits. Supported formats are Google Docs, Google Sheets, PDF, DOCX, XLSX, TXT, Markdown, CSV, and JPEG/PNG/WebP images. Text-based PDFs are extracted; scanned PDFs are passed to Gemini as PDF media. Other file types, legacy DOC/XLS files, and oversized files are skipped or reported in function logs. New files are picked up on the next question. The Drive API may still enforce its own quotas and availability limits.

## Deploy steps

### 1. GitHub पर push करें

```bash
cd whatsapp-docs-bot
git init
git add .
git commit -m "Initial commit"
git branch -M main
git remote add origin https://github.com/<your-username>/whatsapp-docs-bot.git
git push -u origin main
```

### 2. Netlify site बनाएँ

1. [app.netlify.com](https://app.netlify.com) → **Add new site → Import an existing project → GitHub** → यह repo चुनें।
2. Build settings `netlify.toml` से अपने-आप आ जाएँगी (publish: `public`, functions: `netlify/functions`)। Build command खाली छोड़ दें।
3. **Site configuration → Environment variables** में ऊपर वाले variables डालें। `ADMIN_PASSWORD` को source files में न लिखें।
4. **Deploys → Trigger deploy → Deploy site** चलाएँ (env vars डालने के बाद redeploy ज़रूरी है)।
5. Site URL नोट करें, जैसे `https://your-site.netlify.app`। Webhook URL होगा `https://your-site.netlify.app/webhook`।

जाँच: browser में यह खोलें:
```
https://your-site.netlify.app/webhook?hub.mode=subscribe&hub.verify_token=<VERIFY_TOKEN>&hub.challenge=12345
```
जवाब में `12345` दिखना चाहिए।

### 3. Gemini API key

1. [aistudio.google.com/apikey](https://aistudio.google.com/apikey) पर जाएँ → **Create API key**।
2. Key को Netlify में `GEMINI_API_KEY` के रूप में डालें।

## Meta WhatsApp webhook setup (test number के साथ)

1. [developers.facebook.com/apps](https://developers.facebook.com/apps) → **Create App** → use case में **WhatsApp** (या "Other → Business") चुनें।
2. App dashboard में **WhatsApp → API Setup** खोलें:
   - Meta एक **test phone number** देता है। उसका **Phone number ID** कॉपी करें → `PHONE_NUMBER_ID`।
   - **Temporary access token** कॉपी करें → `WHATSAPP_TOKEN` (यह 24 घंटे में expire होता है, नीचे देखें)।
   - **"To"** में अपना WhatsApp नंबर जोड़ें और OTP से verify करें। Test number सिर्फ़ इन verified नंबरों (अधिकतम 5) को ही message भेज सकता है।
3. **WhatsApp → Configuration → Webhook → Edit**:
   - **Callback URL:** `https://your-site.netlify.app/webhook`
   - **Verify token:** वही string जो `VERIFY_TOKEN` में डाली है
   - **Verify and save** दबाएँ। अगर fail हो तो पहले ऊपर वाला browser check करें।
4. उसी page पर **Webhook fields → `messages` → Subscribe** करें। यह step छूट गया तो messages webhook तक नहीं आएँगे।
5. (Recommended) **App settings → Basic → App secret** कॉपी करके Netlify में `APP_SECRET` डालें और redeploy करें।
6. **Test:** अपने verified नंबर से Meta test number पर WhatsApp message भेजें, जैसे:
   - `ABC Class 10 ki fees kitni hai?`
   - `What is the late fee?`
   - `क्या sibling discount मिलता है?`
   - `Hostel hai kya?` → docs में नहीं है, तो "office से संपर्क करें" वाला जवाब आना चाहिए।

### Permanent token (production के लिए)

Temporary token रोज़ expire होता है। Permanent token के लिए:
**Business Settings → Users → System users → Add** (Admin) → **Add assets** में अपनी app चुनें → **Generate new token** → permissions `whatsapp_business_messaging` और `whatsapp_business_management` दें। इस token को `WHATSAPP_TOKEN` में डालें।

## Docs अपडेट करना

- Netlify deploy के बाद `https://your-site.netlify.app/admin` खोलें और `ADMIN_PASSWORD` से sign in करें।
- **Add an institute** में name और unique short code (2–12 letters/numbers, जैसे `ABC` या `NIS`) डालें।
- उसी code को चुनकर `.md` / `.txt` documents upload करें। Public page URL `/abc` जैसे lowercase code से खुलेगा।
- WhatsApp button `WHATSAPP_DISPLAY_NUMBER` पर chat खोलता है और code prefill करता है। User को Send दबाना होगा।
- Demo में सभी institute pages एक ही WhatsApp number इस्तेमाल कर सकते हैं; अलग-अलग short codes documents को अलग रखते हैं। अलग live numbers बाद में चाहिए हों तो हर number का अपना Meta routing setup जोड़ना होगा।
- First message में code न हो तो bot code माँगेगा। Valid code का अगला message institute switch कर देगा।
- Production में institute config, uploaded docs, sender mapping और admin sessions Netlify Blobs में persist होते हैं। Local `netlify dev` में config `institutes.json`, docs `docs/<CODE>/`, और sender/session data `.local-data/` में रखे जाते हैं।
- Git से seed documents जोड़ने हों तो `.md` / `.txt` files को college के `knowledgeSource` folder में रखें और `institutes.json` में code/name/source जोड़ें। नया college जोड़ने के लिए code changes की ज़रूरत नहीं।
- `institutes.json` में हर college का shape `{ "code": "DBIT", "name": "...", "knowledgeSource": "docs/DBIT" }` है। `phoneNumberIds` object में optional `"META_PHONE_NUMBER_ID": "DBIT"` mapping जोड़ें; matching Meta webhook metadata आने पर वही college default होगा। Explicit code message इस default को override कर सकता है।
- साफ़ headings और bullet points वाली files से जवाब बेहतर आते हैं। Office contact details किसी file में ज़रूर रखें।
- Context की सीमा करीब 200,000 characters प्रति institute (`MAX_DOCS_CHARS`) है।

## Website से knowledge import

1. `/admin` में sign in करके **Documents → Import from website** खोलें। College चुनें, उसका public website URL दें और पहले test के लिए `10` pages रखें।
2. सिर्फ़ उस college की अनुमति मिलने पर confirmation checkbox चुनें और **Start import** दबाएँ। Import केवल उसी domain और subdomains पर रहेगा, robots.txt का पालन करेगा, login/forms/media और external links छोड़ेगा, और कम-से-कम एक सेकंड का polite delay रखेगा।
3. HTML pages के साथ PDF, `.docx`, और `.xlsx` files को शामिल किया जा सकता है (अधिकतम 12 MiB प्रति resource)। Scanned PDF या संभावित personal-data pages publish नहीं होंगे; वे review के लिए flag होंगे। Importer `DOC`/`XLS` legacy formats नहीं लेता।
4. सभी results पहले **Pending review** में आते हैं। Source और converted Markdown देखें, ज़रूरत पर Markdown ठीक करें, फिर **Approve & Publish** करें। Bot केवल approved, non-expired Markdown इस्तेमाल करता है। Re-sync बदले हुए pages को नए pending versions में रखता है; पुराने versions restore किए जा सकते हैं।
5. Weekly re-sync केवल super admin द्वारा चुने जाने पर Monday 03:00 UTC पर schedule होता है। हर re-sync की तरह बदली हुई सामग्री review के बिना publish नहीं होगी।

**DBIT test:** यदि Don Bosco Institute of Technology ने website import की अनुमति दी है, तो `/admin` में DBIT चुनकर `https://www.dbit.in` और max pages `10` से शुरू करें। Progress में pages/errors देखें, pending items का preview करें, और केवल सही general-information pages approve करें। `www.dbit.in` crawl अभी अपने-आप शुरू नहीं होता; इसे admin से शुरू करना होता है। Permission न हो तो import न चलाएँ।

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

- Gemini को user's language (English, Hindi, या Hinglish) में सीधे जवाब देने, greeting दोहराने से बचने, और college documents/files का उल्लेख न करने का निर्देश दिया जाता है।
- Markdown headings और emphasis markers हटते हैं; `-`, `+`, `*` list markers साफ़ WhatsApp bullets बनते हैं; `B.Tech.` को `B.Tech` में बदला जाता है।
- Fees/contact details उपलब्ध न हों तो bot guess नहीं करता और office contact की सलाह देता है। Unrelated सवाल politely decline होते हैं और college-related help topics बताए जाते हैं।

## Local testing

```powershell
if (-not (Test-Path .env)) { Copy-Item '.env copy.example' .env }
```

`.env` में `ADMIN_PASSWORD` और `WHATSAPP_DISPLAY_NUMBER` भी भरें; admin password strong और unique रखें।

```powershell
npm install
netlify dev            # Netlify CLI installed globally
```

Meta को local server तक पहुँचाने के लिए `netlify dev --live` या ngrok जैसा tunnel इस्तेमाल करें। सीधे curl से भी test कर सकते हैं (इससे असली WhatsApp reply भेजने की कोशिश होगी, `APP_SECRET` set न हो तब):

```bash
curl -X POST http://localhost:8888/webhook -H "Content-Type: application/json" -d '{
  "entry":[{"changes":[{"value":{"messages":[{"id":"test1","from":"91XXXXXXXXXX","type":"text","text":{"body":"ABC Class 10 ki fees?"}}]}}]}]
}'
```

### Changes के test steps

1. `npm test` चलाएँ। इसमें college-code switching, sender selection reuse, Phone Number ID fallback, Markdown conversion, one-time greeting और website-import crawler/review-safety tests हैं।
2. `netlify dev` चलाकर `http://localhost:8888/test-chat` खोलें। DBIT चुनकर फीस पूछें; फिर admin page से नया college/doc जोड़कर उसी तरह test करें।
3. WhatsApp link/QR flow के लिए admin page से college का `wa.me` link लें। उसे phone पर खोलें, prefilled code भेजें, फिर code के बिना अगला सवाल भेजें। दूसरी college का code भेजकर switching जाँचें।
4. Optional number routing जाँचने के लिए `institutes.json` के `phoneNumberIds` में test Phone Number ID जोड़ें और message में code दिए बिना भेजें। Production में config बदलाव deploy करें; admin-uploaded registry Blobs में persist होती है।
5. हर answer में check करें: पहली reply में welcome एक बार, अगली replies में नहीं; दूसरी college के document facts कभी नहीं; unsupported fees/contact का अनुमान नहीं।
6. Website importer की mocked sample-site, robots-blocking, PDF text extraction, duplicate suppression, unapproved-document exclusion और re-sync tests को भी `npm test` चलाकर verify करें। इसके लिए असली DBIT site crawl ज़रूरी नहीं है।

## Troubleshooting

| समस्या | संभावित कारण |
|--------|--------------|
| Webhook verify fail | `VERIFY_TOKEN` mismatch, या env var डालने के बाद redeploy नहीं हुआ |
| Message आता है पर reply नहीं | Netlify → Functions → `webhook` → Logs देखें। अक्सर कारण होते हैं: token expire, `PHONE_NUMBER_ID` गलत, या भेजने वाला नंबर test recipients में नहीं है |
| `(#131030) Recipient phone number not in allowed list` | API Setup में "To" नंबर जोड़कर verify करें |
| Bot हर बार institute code माँगता है | पहले message में valid code भेजें या public institute page का WhatsApp button इस्तेमाल करें |
| गलत institute के docs दिखते हैं | Sender को सही code भेजकर switch करें; प्रत्येक code के docs `docs/<CODE>/` या उसी code के Blob prefix में अलग रहते हैं |
| Admin page पर sign in नहीं होता | Netlify environment में `ADMIN_PASSWORD` set करके redeploy करें |
| `401 Invalid signature` | `APP_SECRET` गलत है |

**नोट:** Netlify synchronous functions का default timeout 10 सेकंड है। Flash-Lite आम तौर पर 1–3 सेकंड में जवाब दे देता है। Meta कभी-कभी एक ही event दोबारा भेजता है, इसलिए function message ID से duplicate events skip कर देता है (हर warm instance में best-effort)।
