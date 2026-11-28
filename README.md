# WhatsApp Docs Bot

अलग-अलग institutes के documents से जवाब देने वाला WhatsApp chatbot। हर institute का अपना short code और documents होते हैं; user की institute selection sender के साथ याद रखी जाती है।

- **Hosting:** Netlify (GitHub repo से auto-deploy)
- **Webhook:** Netlify Function `netlify/functions/webhook.mjs` → `/webhook`
- **AI:** Gemini 2.5 Flash-Lite (REST API, कोई npm package नहीं)
- **WhatsApp:** Meta WhatsApp Cloud API

## यह कैसे काम करता है

1. **GET `/webhook`**: Meta verification। `hub.verify_token` को `VERIFY_TOKEN` से मिलाता है, सही हो तो `hub.challenge` लौटाता है।
2. नया WhatsApp sender अपने institute का code (जैसे `ABC`) भेजता है। Bot उस sender के लिए code याद रखता है और उसी institute के documents से जवाब देता है।
3. बाद के messages में code की ज़रूरत नहीं। दूसरा valid code भेजकर institute बदला जा सकता है।
4. हर institute की public page (`/<CODE>`, जैसे `/abc`) पर WhatsApp button होता है; button code को पहले से message में भरता है।
5. Bot सिर्फ़ चुने हुए institute के docs से जवाब देता है। जो बात docs में नहीं है, उस पर office से संपर्क करने को कहता है।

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
├── institutes.json         # Initial code-to-name configuration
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
| `PHONE_NUMBER_ID` | हाँ      | WhatsApp → API Setup page पर दिखने वाला Phone number ID (यह फ़ोन नंबर नहीं, एक numeric ID है) |
| `VERIFY_TOKEN`    | हाँ      | अपनी पसंद का कोई random string; Meta webhook setup में यही डालना है |
| `ADMIN_PASSWORD`  | हाँ      | Admin page का strong, unique password |
| `WHATSAPP_DISPLAY_NUMBER` | हाँ | सभी institute pages पर दिखने वाला आपका Meta WhatsApp number, country code समेत, जैसे `919876543210`; यह `PHONE_NUMBER_ID` से जुड़े नंबर से match होना चाहिए |
| `APP_SECRET`      | optional | Meta App Secret। डालने पर हर POST का `X-Hub-Signature-256` check होता है (production में ज़रूर डालें) |
| `GEMINI_MODEL`    | optional | Default: `gemini-3.5-flash-lite` |
| `GRAPH_API_VERSION` | optional | Default: `v23.0` |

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
- Git से seed documents जोड़ने हों तो `.md` / `.txt` files को `docs/<CODE>/` में रखें और code/name को `institutes.json` में जोड़ें।
- साफ़ headings और bullet points वाली files से जवाब बेहतर आते हैं। Office contact details किसी file में ज़रूर रखें।
- Context की सीमा करीब 200,000 characters प्रति institute (`MAX_DOCS_CHARS`) है।

## Local testing

```powershell
if (-not (Test-Path .env)) { Copy-Item '.env copy.example' .env }
```

`.env` में `ADMIN_PASSWORD` और `WHATSAPP_DISPLAY_NUMBER` भी भरें; admin password strong और unique रखें।

```powershell
npm install
npm install -g netlify-cli
netlify dev            # http://localhost:8888 और /admin
```

Meta को local server तक पहुँचाने के लिए `netlify dev --live` या ngrok जैसा tunnel इस्तेमाल करें। सीधे curl से भी test कर सकते हैं (इससे असली WhatsApp reply भेजने की कोशिश होगी, `APP_SECRET` set न हो तब):

```bash
curl -X POST http://localhost:8888/webhook -H "Content-Type: application/json" -d '{
  "entry":[{"changes":[{"value":{"messages":[{"id":"test1","from":"91XXXXXXXXXX","type":"text","text":{"body":"ABC Class 10 ki fees?"}}]}}]}]
}'
```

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
