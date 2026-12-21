-- One row per institute: where its public website is, and when the laptop sync last ran.
-- `npm run sync -- --college X` reads website_url (+ extra_urls) from here; nothing is hard-coded.
-- website_url = '' means "no website": the next sync removes that college's pages and vectors.
CREATE TABLE IF NOT EXISTS colleges (
  college_id      TEXT PRIMARY KEY,
  name            TEXT NOT NULL DEFAULT '',
  website_url     TEXT NOT NULL DEFAULT '',
  extra_urls      TEXT NOT NULL DEFAULT '[]',   -- JSON array, up to 2 more start URLs
  updated_at      TEXT NOT NULL,
  last_synced_at  TEXT,
  last_sync_stats TEXT                          -- JSON summary printed by the last sync
);

-- Carry over websites saved before this table existed.
INSERT OR IGNORE INTO colleges (college_id, website_url, extra_urls, updated_at)
  SELECT college_id, COALESCE(json_extract(start_urls, '$[0]'), ''), json_remove(start_urls, '$[0]'), updated_at FROM sites;
