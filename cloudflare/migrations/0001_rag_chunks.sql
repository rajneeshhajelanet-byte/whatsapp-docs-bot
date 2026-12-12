CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks USING fts5(
  college_code UNINDEXED,
  folder_id UNINDEXED,
  file_id UNINDEXED,
  source_url UNINDEXED,
  file_name,
  modified_time UNINDEXED,
  chunk_text,
  tokenize = 'unicode61 remove_diacritics 2'
);
