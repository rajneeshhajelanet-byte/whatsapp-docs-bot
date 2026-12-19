# site-rag: college website index (Cloudflare Worker + Workflow)

Crawls each college's public website, stores cleaned chunks in **D1** and embeddings in **Vectorize**, and answers questions for **one college at a time**. The Netlify WhatsApp bot calls it server-to-server.

```
Admin "Save websites and sync" / "Sync now" ─┐
Weekly cron (Sun 02:00 IST) ─────────────────┴─► CrawlWorkflow (one run per college)
    robots.txt + sitemap ─► pages ─► PDFs (text, OCR for scans) ─► notice images (OCR)
    clean ─► content_hash unchanged? skip : chunk (~500 tokens, 60 overlap) ─► embed (bge-m3) ─► Vectorize + D1
    pages gone from the site ─► deleted from D1 + Vectorize

WhatsApp question ─► webhook resolves college from server-side mapping ─► /search {collegeId} ─► top 5 chunks
    ─► Gemini answers only from them + "Source: <url>"; nothing matched ─► "This information is not on the website."
```

## Setup (once)

1. `cd site-rag && npm install`
2. `npx wrangler login`. Workflows with 5-minute CPU steps need the **Workers Paid** plan.
3. `npm run setup`. This step:
   - creates the D1 database `college-site-rag` and writes its id into `wrangler.jsonc`
   - creates the Vectorize index `college-site-rag` (1024 dims, cosine)
   - creates the **metadata index on `college_id` before any vector is inserted**
   - applies `migrations/`, deploys the Worker and sets the `SITE_RAG_TOKEN` secret (saved to `.site-rag-token`, git-ignored)
4. In Netlify, set environment variables `SITE_RAG_URL` (the workers.dev URL that deploy printed) and `SITE_RAG_TOKEN`, then redeploy.
5. In the admin page, under **College website (indexed for answers)**, pick the institute, enter its URLs, tick the permission box, and press **Save websites and sync**. Press **Refresh status** to follow the crawl.

## Isolation between colleges

- Every vector has id `<COLLEGE>-<chunk_id>`, metadata `{college_id, url}`, and namespace `<COLLEGE>`.
- `src/store.mjs` is the only code that reads `pages`/`chunks` or calls Vectorize. Every function in it is bound to one `college_id`. Every SQL statement has `college_id = ?`, and every vector query uses `filter: {college_id}` + `namespace`. Results whose metadata does not match are dropped again in code.
- `test/isolation-guard.test.mjs` fails if SQL on pages/chunks appears anywhere else, or if a statement lacks the filter.
- The bot finds the college **only** from server-side mappings, in this order: admin mapping for the phone number → the WhatsApp business number → the number's stored link. A typed code links a number only when it has no mapping yet. Typing another college's code never switches it. Voice notes never link.
- To repair vectors that were inserted before the metadata index existed: `POST /sites/reindex {collegeId}`. It re-embeds and re-upserts every chunk.

## Endpoints (Bearer `SITE_RAG_TOKEN`)

| Method | Path | Body | |
|---|---|---|---|
| POST | `/sites/sync` | `{collegeId, urls?}` | save URLs (optional) and start a crawl; 409 if one is running |
| GET | `/sites/status?collegeId=` | | index size, last run stats, live progress |
| POST | `/sites/reindex` | `{collegeId}` | re-embed all chunks of a college |
| POST | `/sites/remove` | `{collegeId}` | delete the college's index |
| POST | `/search` | `{collegeId, question}` | top chunks (used by the bot) |
| POST | `/ask` | `{collegeId, question}` | grounded answer + sources from Workers AI alone |
| POST | `/transcribe` | raw audio bytes | Whisper text + language; audio is not stored |

## Crawl rules

- Stays on the start URLs' hosts (www and non-www count as one), obeys robots.txt (including Crawl-delay), and waits at least 1 s between requests.
- Never fetches login, portal, result, merit-list, admit-card, attendance or payment paths. Documents that look like per-student records (roll/seat numbers with many IDs) are skipped and listed in the run stats as `student-data`.
- PDFs: text layer first. Pages with no text are scanned pages, and their image is OCR'd with `llama-4-scout` (max 30 pages per PDF). Notice images (fee, notice, circular, timetable…) are OCR'd too (max 300 per run).
- Re-crawl: PDFs and images use ETag/Last-Modified, and identical bytes are not re-OCR'd. Pages whose `content_hash` is unchanged are not re-embedded.
- Safety: if the site is down, or more than half the pages are missing, nothing is deleted.

## Tuning

- `MIN_SCORE` (wrangler.jsonc vars, default 0.45): matches below this cosine score count as "not on the website". Raise it if unrelated pages are cited; lower it if real answers are missed.
- Limits are in `src/config.mjs`.

## Tests

`npm test` runs the Worker code against in-memory D1 (SQLite), Vectorize and Workers AI fakes. It covers the crawl, re-crawl hash skipping, deletion safety, robots.txt and isolation. The repo root's `npm test` also runs the end-to-end WhatsApp isolation and voice tests.
