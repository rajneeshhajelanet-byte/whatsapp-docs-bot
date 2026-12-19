-- Accreditation records and evidence-file REFERENCES. File bytes live in the college's storage
-- (Google Shared Drive or the private R2 bucket), never in D1. Every row carries college_id.

CREATE TABLE IF NOT EXISTS records (
  id            TEXT PRIMARY KEY,
  college_id    TEXT NOT NULL,
  entity_type   TEXT NOT NULL,
  academic_year TEXT NOT NULL,
  status        TEXT NOT NULL,          -- pending | staff_confirmed | approved | rejected
  doc           TEXT NOT NULL,          -- full record JSON (data, uncertainFields, duplicateOf, source, ...)
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_records_college ON records (college_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_records_type ON records (college_id, entity_type, academic_year);

CREATE TABLE IF NOT EXISTS files (
  id            TEXT PRIMARY KEY,       -- the evidence id
  college_id    TEXT NOT NULL,
  record_id     TEXT,
  storage_type  TEXT NOT NULL,          -- r2 | google_drive
  file_id       TEXT,                   -- R2 object key or Drive file id (null when the upload failed)
  path          TEXT NOT NULL,          -- logical folder path, e.g. NAAC Evidence/2026-27/events/AI Workshop
  name          TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  size          INTEGER NOT NULL,
  sha256        TEXT,
  upload_status TEXT NOT NULL,          -- uploaded | failed
  upload_error  TEXT,
  external_url  TEXT,                   -- Drive webViewLink (Drive enforces its own sharing)
  doc           TEXT NOT NULL,          -- evidence metadata JSON (review status, exif, uploader, ...)
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_college ON files (college_id, record_id);

CREATE TABLE IF NOT EXISTS storage_config (
  college_id      TEXT PRIMARY KEY,
  storage_type    TEXT NOT NULL,        -- r2 | google_drive
  shared_drive_id TEXT,
  root_folder     TEXT NOT NULL DEFAULT 'NAAC Evidence',
  updated_at      TEXT NOT NULL
);
