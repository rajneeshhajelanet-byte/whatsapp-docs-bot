// Crawl bookkeeping tables (sites, crawl_runs, crawl_queue). They hold URLs and counters only,
// never page text. Every statement is scoped by college_id as well.

import { assertCollegeId } from "./store.mjs";

const MAX_QUEUE_PER_RUN = 15_000;

export function runsFor(env, collegeId) {
  const college = assertCollegeId(collegeId);
  const db = env.DB;
  const now = () => new Date().toISOString();

  return Object.freeze({
    async saveSite(startUrls) {
      await db.prepare(
        `INSERT INTO sites (college_id, start_urls, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(college_id) DO UPDATE SET start_urls = excluded.start_urls, updated_at = excluded.updated_at`,
      ).bind(college, JSON.stringify(startUrls), now()).run();
    },

    async getSite() {
      const row = await db.prepare("SELECT start_urls, updated_at FROM sites WHERE college_id = ?").bind(college).first();
      return row ? { startUrls: JSON.parse(row.start_urls), updatedAt: row.updated_at } : null;
    },

    async removeSite() {
      await db.prepare("DELETE FROM sites WHERE college_id = ?").bind(college).run();
    },

    /** A run still in progress (started in the last 12 hours), if any. */
    async activeRun() {
      return db.prepare(
        `SELECT * FROM crawl_runs WHERE college_id = ? AND status IN ('queued', 'running')
         AND started_at > ? ORDER BY started_at DESC LIMIT 1`,
      ).bind(college, new Date(Date.now() - 12 * 3600_000).toISOString()).first();
    },

    async latestRun() {
      return db.prepare("SELECT * FROM crawl_runs WHERE college_id = ? ORDER BY started_at DESC LIMIT 1").bind(college).first();
    },

    async createRun(runId, mode, trigger) {
      await db.prepare(
        "INSERT INTO crawl_runs (id, college_id, mode, trigger, status, started_at) VALUES (?, ?, ?, ?, 'queued', ?)",
      ).bind(runId, college, mode, trigger, now()).run();
    },

    async updateRun(runId, { status, stats, error, finished } = {}) {
      await db.prepare(
        `UPDATE crawl_runs SET status = COALESCE(?, status), stats = COALESCE(?, stats), error = COALESCE(?, error),
           finished_at = CASE WHEN ? THEN ? ELSE finished_at END
         WHERE college_id = ? AND id = ?`,
      ).bind(status ?? null, stats ? JSON.stringify(stats) : null, error ?? null, finished ? 1 : 0, now(), college, runId).run();
    },

    async enqueue(runId, items) {
      if (!items.length) return;
      const row = await db.prepare("SELECT COUNT(*) AS n FROM crawl_queue WHERE college_id = ? AND run_id = ?").bind(college, runId).first();
      if (Number(row?.n || 0) >= MAX_QUEUE_PER_RUN) return;
      const statements = [];
      for (let i = 0; i < items.length; i += 20) {
        const slice = items.slice(i, i + 20);
        statements.push(db.prepare(
          `INSERT OR IGNORE INTO crawl_queue (run_id, college_id, url, kind, hint, status) VALUES ${slice.map(() => "(?, ?, ?, ?, ?, 'pending')").join(", ")}`,
        ).bind(...slice.flatMap((item) => [runId, college, item.url, item.kind, (item.hint || "").slice(0, 200)])));
      }
      await db.batch(statements);
    },

    async nextItems(runId, limit) {
      const { results } = await db.prepare(
        "SELECT url, kind, hint FROM crawl_queue WHERE college_id = ? AND run_id = ? AND status = 'pending' ORDER BY rowid LIMIT ?",
      ).bind(college, runId, limit).all();
      return results;
    },

    async setItemStatus(runId, url, status, note = null) {
      await db.prepare("UPDATE crawl_queue SET status = ?, note = ? WHERE college_id = ? AND run_id = ? AND url = ?")
        .bind(status, note ? String(note).slice(0, 300) : null, college, runId, url).run();
    },

    async countItems(runId) {
      const { results } = await db.prepare(
        "SELECT status, COUNT(*) AS n FROM crawl_queue WHERE college_id = ? AND run_id = ? GROUP BY status",
      ).bind(college, runId).all();
      return Object.fromEntries(results.map((r) => [r.status, Number(r.n)]));
    },

    async skipRemaining(runId, note) {
      await db.prepare("UPDATE crawl_queue SET status = 'skipped-limit', note = ? WHERE college_id = ? AND run_id = ? AND status = 'pending'")
        .bind(note, college, runId).run();
    },

    /** Items worth showing the admin: student-data skips, errors, oversized files. */
    async notes(runId) {
      const { results } = await db.prepare(
        `SELECT url, status, note FROM crawl_queue WHERE college_id = ? AND run_id = ?
         AND status IN ('student-data', 'error', 'too-large', 'skipped-limit') ORDER BY status, url LIMIT 200`,
      ).bind(college, runId).all();
      return results;
    },

    async clearQueue(runId) {
      await db.prepare("DELETE FROM crawl_queue WHERE college_id = ? AND run_id = ?").bind(college, runId).run();
    },
  });
}

export async function listSiteCollegeIds(env) {
  const { results } = await env.DB.prepare("SELECT college_id FROM sites ORDER BY college_id").all();
  return results.map((r) => r.college_id);
}
