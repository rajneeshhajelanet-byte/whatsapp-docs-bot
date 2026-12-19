// The ONLY module that reads or writes the `pages` / `chunks` tables or Vectorize.
// Every operation is bound to one college_id by forCollege(); there is no unscoped export.
// test/isolation-guard.test.mjs fails the build if SQL on pages/chunks appears anywhere else
// or if a pages/chunks statement here lacks "college_id = ?".

import { LIMITS } from "./config.mjs";
import { sha256Hex } from "./text.mjs";

const COLLEGE_ID = /^[A-Z0-9]{2,12}$/;
const D1_MAX_PARAMS = 100; // bound parameters per D1 statement

export function assertCollegeId(collegeId) {
  if (typeof collegeId !== "string" || !COLLEGE_ID.test(collegeId)) {
    throw new Error("A valid college_id is required for every data access.");
  }
  return collegeId;
}

const placeholders = (n) => Array.from({ length: n }, () => "?").join(",");

/** Data access for one college. All SQL filters on college_id; all vector calls filter on it too. */
export function forCollege(env, collegeId) {
  const college = assertCollegeId(collegeId);
  const db = env.DB;
  const index = env.VECTORIZE;
  const vectorId = (chunkId) => `${college}-${chunkId}`;
  const chunkIdOf = (pageId, i) => `${pageId}-${i}`;

  async function deleteVectors(ids) {
    for (let i = 0; i < ids.length; i += 500) await index.deleteByIds(ids.slice(i, i + 500));
  }

  async function upsertVectors(items) {
    // items: [{ chunkId, values, url }]
    for (let i = 0; i < items.length; i += 500) {
      await index.upsert(items.slice(i, i + 500).map((item) => ({
        id: vectorId(item.chunkId),
        values: item.values,
        namespace: college,
        metadata: { college_id: college, url: item.url },
      })));
    }
  }

  return Object.freeze({
    collegeId: college,
    vectorId,

    pageIdFor: async (url) => (await sha256Hex(`${college}\n${url}`)).slice(0, 20),

    /** Top matches for a query vector, read back from D1. Never returns another college's rows. */
    async search(vector, { topK = LIMITS.topK, minScore = 0 } = {}) {
      const result = await index.query(vector, {
        topK,
        namespace: college,
        filter: { college_id: college },
        returnMetadata: "all",
      });
      const prefix = `${college}-`;
      const matches = (result?.matches || []).filter((m) =>
        m.score >= minScore && m.metadata?.college_id === college && String(m.id).startsWith(prefix));
      if (!matches.length) return [];
      const chunkIds = matches.map((m) => String(m.id).slice(prefix.length));
      const { results } = await db.prepare(
        `SELECT c.id, c.text, c.url, p.title FROM chunks c
         JOIN pages p ON p.id = c.page_id AND p.college_id = c.college_id
         WHERE c.college_id = ? AND c.id IN (${placeholders(chunkIds.length)})`,
      ).bind(college, ...chunkIds).all();
      const byId = new Map(results.map((row) => [row.id, row]));
      return matches
        .map((m, i) => byId.get(chunkIds[i]) && { ...byId.get(chunkIds[i]), score: m.score })
        .filter(Boolean);
    },

    async getPageByUrl(url) {
      return db.prepare(
        `SELECT p.id, p.url, p.title, p.type, p.content_hash, p.source_hash, p.validator,
                (SELECT COUNT(*) FROM chunks c WHERE c.college_id = ? AND c.page_id = p.id) AS chunk_count
         FROM pages p WHERE p.college_id = ? AND p.url = ?`,
      ).bind(college, college, url).first();
    },

    async countPages() {
      const row = await db.prepare("SELECT COUNT(*) AS n FROM pages WHERE college_id = ?").bind(college).first();
      return Number(row?.n || 0);
    },

    async markSeen(pageId, runId, { sourceHash = null, validator = null } = {}) {
      await db.prepare(
        `UPDATE pages SET last_seen_run = ?, source_hash = COALESCE(?, source_hash), validator = COALESCE(?, validator)
         WHERE college_id = ? AND id = ?`,
      ).bind(runId, sourceHash, validator, college, pageId).run();
    },

    /** Another URL already saved in this run with the same content (e.g. /about and /about.html). */
    async seenDuplicate(contentHash, runId, url) {
      const row = await db.prepare(
        "SELECT url FROM pages WHERE college_id = ? AND content_hash = ? AND last_seen_run = ? AND url <> ? LIMIT 1",
      ).bind(college, contentHash, runId, url).first();
      return row?.url || null;
    },

    /**
     * Replace a page's chunks. Vectors are written first: if the D1 write then fails, the page's
     * content_hash is unchanged in D1, so the next run re-embeds and overwrites them.
     */
    async savePage(page, chunkTexts, vectors, { runId, oldChunkCount = 0 }) {
      await upsertVectors(chunkTexts.map((_, i) => ({ chunkId: chunkIdOf(page.id, i), values: vectors[i], url: page.url })));
      const statements = [
        db.prepare("DELETE FROM chunks WHERE college_id = ? AND page_id = ?").bind(college, page.id),
        db.prepare(
          `INSERT INTO pages (id, college_id, url, title, type, content_hash, source_hash, validator, fetched_at, last_seen_run)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET url = excluded.url, title = excluded.title, type = excluded.type,
             content_hash = excluded.content_hash, source_hash = excluded.source_hash, validator = excluded.validator,
             fetched_at = excluded.fetched_at, last_seen_run = excluded.last_seen_run
           WHERE pages.college_id = ?`,
        ).bind(page.id, college, page.url, page.title, page.type, page.contentHash, page.sourceHash || null,
          page.validator || null, page.fetchedAt, runId, college),
      ];
      const perRow = 6;
      const rowsPerStatement = Math.floor(D1_MAX_PARAMS / perRow);
      for (let i = 0; i < chunkTexts.length; i += rowsPerStatement) {
        const slice = chunkTexts.slice(i, i + rowsPerStatement);
        const values = slice.flatMap((text, j) => [chunkIdOf(page.id, i + j), college, page.id, i + j, text, page.url]);
        statements.push(db.prepare(
          `INSERT INTO chunks (id, college_id, page_id, chunk_index, text, url) VALUES ${slice.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
        ).bind(...values));
      }
      await db.batch(statements);
      if (oldChunkCount > chunkTexts.length) {
        await deleteVectors(Array.from({ length: oldChunkCount - chunkTexts.length },
          (_, k) => vectorId(chunkIdOf(page.id, chunkTexts.length + k))));
      }
    },

    /** Pages not seen in this run (removed from the site, now blocked, or now flagged). */
    async listUnseen(runId) {
      const { results } = await db.prepare(
        `SELECT p.id, p.url, (SELECT COUNT(*) FROM chunks c WHERE c.college_id = ? AND c.page_id = p.id) AS chunk_count
         FROM pages p WHERE p.college_id = ? AND (p.last_seen_run IS NULL OR p.last_seen_run <> ?)`,
      ).bind(college, college, runId).all();
      return results;
    },

    async deletePage(page) {
      const { results } = await db.prepare("SELECT id FROM chunks WHERE college_id = ? AND page_id = ?").bind(college, page.id).all();
      const ids = new Set(results.map((r) => vectorId(r.id)));
      for (let i = 0; i < Number(page.chunk_count || 0); i++) ids.add(vectorId(chunkIdOf(page.id, i)));
      await deleteVectors([...ids]);
      await db.batch([
        db.prepare("DELETE FROM chunks WHERE college_id = ? AND page_id = ?").bind(college, page.id),
        db.prepare("DELETE FROM pages WHERE college_id = ? AND id = ?").bind(college, page.id),
      ]);
    },

    /** Chunks in id order after `afterId`, for re-embedding (reindex). */
    async listChunks(afterId, limit) {
      const { results } = await db.prepare(
        `SELECT c.id, c.text, c.url, p.title FROM chunks c
         JOIN pages p ON p.id = c.page_id AND p.college_id = c.college_id
         WHERE c.college_id = ? AND c.id > ? ORDER BY c.id LIMIT ?`,
      ).bind(college, afterId, limit).all();
      return results;
    },

    upsertChunkVectors: (rows, vectors) =>
      upsertVectors(rows.map((row, i) => ({ chunkId: row.id, values: vectors[i], url: row.url }))),

    async stats() {
      return db.prepare(
        `SELECT (SELECT COUNT(*) FROM pages WHERE college_id = ?) AS pages,
                (SELECT COUNT(*) FROM chunks WHERE college_id = ?) AS chunks,
                (SELECT MAX(fetched_at) FROM pages WHERE college_id = ?) AS last_change`,
      ).bind(college, college, college).first();
    },
  });
}

/** Text that is embedded for a chunk: the page title gives the chunk context. */
export const embeddingInput = (title, text) => `${title}\n\n${text}`;
