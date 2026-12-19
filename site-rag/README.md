# site-rag: college website index (Cloudflare Free plan)

The college website index has two parts:

- **A light query Worker**, deployed on the Cloudflare **Free** plan. It has no CPU limit setting, no Workflow and no cron.
- **A Node script, `sync.js`**, that you run from a laptop. It does all the heavy work.

The Netlify WhatsApp bot calls the Worker server-to-server. Each call covers one college at a time.

```
Laptop:  npm run sync -- --college DBIT     (or --all)
    colleges table (D1) ─► website URL(s) for that college
    robots.txt + sitemap ─► pages (same domain, 1 s apart) ─► PDFs (text; scans OCR'd via Workers AI REST)
    ─► notice images (OCR) ─► clean ─► content_hash unchanged? skip : chunk (~500 tokens)
    ─► embeddings (Workers AI REST, batches of 50) ─► Vectorize REST (NDJSON upsert) + D1 REST (batch)
    pages gone from the site ─► deleted from D1 + Vectorize
    prints: pages / chunks / vectors written, pages that failed

Worker (Free plan):
    POST /query {collegeId, question} ─► embed question ─► Vectorize (filter college_id) ─► chunk text from D1
    ─► {matches:[{title,url,text,score}], indexedPages}
WhatsApp question ─► webhook resolves the college from the server-side mapping ─► /query ─► Gemini answers
    only from those chunks + "Source: <url>"; if nothing matches ─► "This information is not on the website."
```

## Setup (once)

1. `cd site-rag && npm install`
2. `npx wrangler login`
3. `npm run setup`. This step:
   - finds the existing D1 database `college-site-rag` and Vectorize index `college-site-rag`, or creates them if they are missing
   - makes sure the metadata index on `college_id` exists
   - applies `migrations/`, deploys the Worker, and sets the `SITE_RAG_TOKEN` secret. The token is also saved to `.site-rag-token`, which is git-ignored.
   - It is safe to run again.
4. In Netlify, set the environment variables `SITE_RAG_URL` (the workers.dev URL that deploy printed) and `SITE_RAG_TOKEN`, then redeploy.
5. Create `site-rag/.env` from `.env.example` with `CF_ACCOUNT_ID` and `CF_API_TOKEN`. The token needs Workers AI Read, D1 Edit and Vectorize Edit. `.env` is git-ignored. Never put the token in code.

## Syncing a college

1. On the admin page, under **College website (indexed for answers)**, pick the institute, enter its URLs, tick the permission box and press **Save websites**. This only records the URLs in the D1 `colleges` table.
2. On the laptop, run `npm run sync -- --college DBIT`, or `npm run sync -- --all` for every college in the table.
3. Run it again whenever the website changes. Unchanged pages are skipped, so a re-sync is quick and costs almost no Workers AI usage.

The admin page shows **Last synced** and the page and chunk counts for each college. If a college's URLs are cleared on the admin page, the next sync removes all of its pages.

The crawl's queue is kept in memory on the laptop. Only `pages`, `chunks` and `colleges` live in D1.

## Isolation between colleges

- Every vector has the id `<COLLEGE>-<page>-<n>`, the metadata `{college_id, url}` and the namespace `<COLLEGE>`.
- `src/store.mjs` is the only code that reads `pages`/`chunks` or calls Vectorize. Every function in it is bound to one `college_id`:
  - every SQL statement has `college_id = ?`
  - every vector query uses `filter: {college_id}` plus `namespace`
  - results whose metadata does not match are dropped again in code
- `test/isolation-guard.test.mjs` fails if SQL on pages/chunks appears anywhere else, or if a statement lacks the filter.
- The bot finds the college **only** from server-side mappings, never from typed text.
- Live check after syncing two colleges: `SITE_RAG_URL=... SITE_RAG_TOKEN=... npm run isolation-check -- --a DBIT --a-host dbit.in --b OTHER --question "..."`

## Worker endpoints (Bearer `SITE_RAG_TOKEN`)

| Method | Path | Body | |
|---|---|---|---|
| GET | `/health` | | `{ok:true}` (no token needed) |
| POST | `/query` | `{collegeId, question, topK?}` | top chunks with source URLs (used by the bot) |
| POST | `/colleges` | `{collegeId, name?, urls[]}` | save a college's website URLs (no crawl) |
| GET | `/colleges` | | every college: websites, last synced, pages, chunks |
| GET | `/colleges/status?collegeId=` | | the same, for one college |
| POST | `/transcribe` | raw audio bytes | Whisper text + language for voice notes; the audio is not stored |

## Crawl rules (sync.js)

- Same domain as the start URLs only (www and non-www count as one).
- Obeys robots.txt, including Crawl-delay, and waits at least 1 s between requests.
- Never fetches login, portal, result, merit-list, admit-card, attendance or payment paths.
- Skips documents that look like per-student records, and reports them in the summary.
- PDFs: the text layer is read first. Scanned pages are OCR'd with `@cf/meta/llama-4-scout-17b-16e-instruct` through the Workers AI REST API. Notice images are OCR'd too.
- Safety: if the site is down, or more than half its pages are missing, nothing is deleted.
- Cloudflare API calls are paced (about 4 per second) and retried on 429/5xx.

## Tuning

- `MIN_SCORE` (in the vars in `wrangler.jsonc`, default 0.45): matches below this cosine score count as "not on the website".
- The crawl limits are in `src/config.mjs`.

## Tests

`npm test` runs against in-memory fakes of D1 (SQLite), Vectorize and Workers AI. It covers:

- the Worker
- the crawl, hash skipping and deletion safety
- isolation
- `sync.js` end to end against a fake Cloudflare REST API (`test/sync.test.mjs`)
