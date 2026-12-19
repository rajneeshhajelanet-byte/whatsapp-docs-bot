-- Public website content of each college, plus crawl bookkeeping. No student data is stored.
-- Every table carries college_id; every query filters on it (see src/store.mjs).

CREATE TABLE IF NOT EXISTS pages (
  id            TEXT PRIMARY KEY,               -- sha256(college_id + url), 20 hex chars
  college_id    TEXT NOT NULL,
  url           TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  type          TEXT NOT NULL CHECK (type IN ('html', 'pdf', 'image')),
  content_hash  TEXT NOT NULL,                  -- sha256 of cleaned title + text; unchanged => skipped
  fetched_at    TEXT NOT NULL,                  -- when this content was last (re)indexed
  source_hash   TEXT,                           -- sha256 of the downloaded bytes (skips re-OCR of same file)
  validator     TEXT,                           -- JSON {etag, lastModified} for conditional re-fetch
  last_seen_run TEXT,                           -- crawl run that last found this page on the site
  UNIQUE (college_id, url)
);
CREATE INDEX IF NOT EXISTS idx_pages_college ON pages (college_id, last_seen_run);
CREATE INDEX IF NOT EXISTS idx_pages_hash ON pages (college_id, content_hash);

CREATE TABLE IF NOT EXISTS chunks (
  id          TEXT PRIMARY KEY,                 -- "<page_id>-<chunk_index>"; vector id is "<college_id>-<id>"
  college_id  TEXT NOT NULL,
  page_id     TEXT NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  text        TEXT NOT NULL,
  url         TEXT NOT NULL,
  UNIQUE (page_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_chunks_college_page ON chunks (college_id, page_id);

CREATE TABLE IF NOT EXISTS sites (
  college_id TEXT PRIMARY KEY,
  start_urls TEXT NOT NULL,                     -- JSON array, 1-3 URLs
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crawl_runs (
  id          TEXT PRIMARY KEY,
  college_id  TEXT NOT NULL,
  mode        TEXT NOT NULL,                    -- crawl | reindex | purge
  trigger     TEXT NOT NULL,                    -- admin | weekly
  status      TEXT NOT NULL,                    -- queued | running | complete | failed
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  stats       TEXT,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_college ON crawl_runs (college_id, started_at);

CREATE TABLE IF NOT EXISTS crawl_queue (
  run_id     TEXT NOT NULL,
  college_id TEXT NOT NULL,
  url        TEXT NOT NULL,
  kind       TEXT NOT NULL,
  hint       TEXT,
  status     TEXT NOT NULL DEFAULT 'pending',
  note       TEXT,
  PRIMARY KEY (run_id, url)
);
CREATE INDEX IF NOT EXISTS idx_queue_pending ON crawl_queue (college_id, run_id, status);
