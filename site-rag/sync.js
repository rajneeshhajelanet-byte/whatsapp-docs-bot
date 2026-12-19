// Laptop sync: crawls each college's public website and writes pages, chunks and vectors into the
// SAME D1 database and Vectorize index the query Worker reads. Heavy work (crawling, PDF parsing,
// OCR, embeddings) runs here, so the Worker fits the Cloudflare Free plan.
//
//   npm run sync -- --college DBIT     one institute (website from the D1 `colleges` table)
//   npm run sync -- --all              every institute in the `colleges` table
//
// Needs site-rag/.env (git-ignored) with CF_ACCOUNT_ID and CF_API_TOKEN. The token needs:
// Workers AI (Read), D1 (Edit), Vectorize (Edit). See .env.example.
//
// The crawler/PDF/chunk/store code is the same as before (src/crawl.mjs, src/store.mjs); here it
// talks to Cloudflare through the REST API instead of Worker bindings. The crawl queue is kept in
// a local in-memory SQLite database, so D1 only receives pages, chunks and the sync summary.

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crawlStep, finalizeRun, setupRun } from "./src/crawl.mjs";
import { LIMITS } from "./src/config.mjs";
import { listSiteCollegeIds, runsFor } from "./src/runs.mjs";
import { assertCollegeId, forCollege } from "./src/store.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const API = "https://api.cloudflare.com/client/v4";

// ---------------------------------------------------------------- configuration

/** database_id and index name come from wrangler.jsonc, so the Worker and the sync always match. */
export function readWranglerConfig(file = path.join(ROOT, "wrangler.jsonc")) {
  const text = fs.readFileSync(file, "utf8").split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
  const config = JSON.parse(text);
  return {
    databaseId: config.d1_databases?.[0]?.database_id,
    indexName: config.vectorize?.[0]?.index_name,
    minScore: config.vars?.MIN_SCORE,
  };
}

function loadDotEnv() {
  const file = path.join(ROOT, ".env");
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

// ---------------------------------------------------------------- Cloudflare REST client

/**
 * Cloudflare API client with a request pace (the API allows ~1200 requests / 5 minutes per user)
 * and retries on 429 / 5xx.
 */
export function createCloudflareClient({ accountId, apiToken, fetchImpl = globalThis.fetch, minIntervalMs = 260, retries = 5 }) {
  let nextSlot = 0;
  async function pace() {
    const now = Date.now();
    const wait = Math.max(0, nextSlot - now);
    nextSlot = Math.max(now, nextSlot) + minIntervalMs;
    if (wait) await new Promise((r) => setTimeout(r, wait));
  }
  async function request(pathname, { method = "POST", json, body, contentType } = {}) {
    for (let attempt = 0; ; attempt++) {
      await pace();
      let response;
      try {
        response = await fetchImpl(`${API}/accounts/${accountId}${pathname}`, {
          method,
          headers: {
            Authorization: `Bearer ${apiToken}`,
            ...(json ? { "Content-Type": "application/json" } : contentType ? { "Content-Type": contentType } : {}),
          },
          body: json ? JSON.stringify(json) : body,
          signal: AbortSignal.timeout(120_000),
        });
      } catch (error) {
        if (attempt >= retries) throw new Error(`Cloudflare API unreachable (${pathname}): ${error.message}`);
        await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < retries) {
        const retryAfter = Number(response.headers.get("retry-after")) * 1000;
        await new Promise((r) => setTimeout(r, retryAfter || 2000 * 2 ** attempt));
        continue;
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        const message = (data.errors || []).map((e) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${response.status}`;
        if (response.status === 401 || response.status === 403) {
          throw new Error(`Cloudflare refused the API token (${message}). Check CF_API_TOKEN permissions: Workers AI, D1 Edit, Vectorize Edit.`);
        }
        throw new Error(`Cloudflare API ${pathname} failed: ${message}`);
      }
      return data.result;
    }
  }
  return { request };
}

/** env.AI over REST: same run(model, inputs) -> result as the Worker binding. */
export function restAi(client) {
  return {
    run: (model, inputs) => client.request(`/ai/run/${model}`, { json: inputs }),
  };
}

/** env.VECTORIZE over REST (v2). Counts what was written and deleted. */
export function restVectorize(client, indexName) {
  const counts = { upserted: 0, deleted: 0 };
  const base = `/vectorize/v2/indexes/${encodeURIComponent(indexName)}`;
  return {
    counts,
    async upsert(vectors) {
      if (!vectors.length) return { count: 0 };
      const body = `${vectors.map((v) => JSON.stringify(v)).join("\n")}\n`;
      const result = await client.request(`${base}/upsert`, { body, contentType: "application/x-ndjson" });
      counts.upserted += vectors.length;
      return result;
    },
    async deleteByIds(ids) {
      if (!ids.length) return { count: 0 };
      const result = await client.request(`${base}/delete_by_ids`, { json: { ids } });
      counts.deleted += ids.length;
      return result;
    },
    async query() {
      throw new Error("The sync never queries Vectorize; searching happens in the Worker.");
    },
  };
}

/** env.DB over the D1 REST API. batch() runs as one transaction (D1 rolls back on any failure). */
export function restD1(client, databaseId) {
  const counts = { chunksWritten: 0 };
  const endpoint = `/d1/database/${databaseId}/query`;
  const countChunks = (sql, params) => {
    if (/^\s*INSERT INTO chunks\b/i.test(sql)) counts.chunksWritten += params.length / 6;
  };
  const statement = (sql, params = []) => ({
    sql,
    params,
    bind: (...values) => statement(sql, values.map((v) => (v === undefined ? null : v))),
    async all() {
      const [result] = await client.request(endpoint, { json: { sql, params } });
      return { results: result?.results || [], meta: result?.meta };
    },
    async first() {
      const { results } = await this.all();
      return results[0] || null;
    },
    async run() {
      const [result] = await client.request(endpoint, { json: { sql, params } });
      countChunks(sql, params);
      return { meta: result?.meta || {} };
    },
  });
  return {
    counts,
    prepare: (sql) => statement(sql),
    async batch(statements) {
      if (!statements.length) return [];
      const results = await client.request(endpoint, { json: { batch: statements.map((s) => ({ sql: s.sql, params: s.params })) } });
      for (const s of statements) countChunks(s.sql, s.params);
      return results.map((r) => ({ results: r?.results || [], meta: r?.meta || {} }));
    },
  };
}

/** Local SQLite with the same D1 statement API, for crawl_runs / crawl_queue only. */
function localD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(ROOT, "migrations", "0001_init.sql"), "utf8"));
  const statement = (sql, params = []) => ({
    sql,
    params,
    bind: (...values) => statement(sql, values.map((v) => (v === undefined ? null : v))),
    async all() {
      return { results: db.prepare(sql).all(...params).map((row) => ({ ...row })) };
    },
    async first() {
      const row = db.prepare(sql).get(...params);
      return row ? { ...row } : null;
    },
    async run() {
      const info = db.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes) } };
    },
  });
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

const LOCAL_TABLES = /\bcrawl_(queue|runs)\b/i;

/** Queue/run bookkeeping stays on the laptop; pages, chunks and colleges go to D1. */
function hybridD1(remote, local) {
  const pick = (sql) => (LOCAL_TABLES.test(sql) ? local : remote);
  return {
    counts: remote.counts,
    prepare: (sql) => pick(sql).prepare(sql),
    async batch(statements) {
      if (!statements.length) return [];
      const target = pick(statements[0].sql);
      if (statements.some((s) => pick(s.sql) !== target)) throw new Error("A batch cannot mix local and D1 tables.");
      return target.batch(statements);
    },
  };
}

/** The env the crawler expects (AI, DB, VECTORIZE), backed by the Cloudflare REST API. */
export function createSyncEnv({ accountId, apiToken, databaseId, indexName, minScore, fetchImpl, minIntervalMs }) {
  if (!accountId || !apiToken) throw new Error("Set CF_ACCOUNT_ID and CF_API_TOKEN in site-rag/.env (see .env.example).");
  if (!databaseId || /REPLACE/.test(databaseId)) throw new Error("wrangler.jsonc has no D1 database_id.");
  const client = createCloudflareClient({ accountId, apiToken, fetchImpl, minIntervalMs });
  const remote = restD1(client, databaseId);
  return {
    AI: restAi(client),
    DB: hybridD1(remote, localD1()),
    VECTORIZE: restVectorize(client, indexName),
    MIN_SCORE: minScore,
  };
}

// ---------------------------------------------------------------- sync

const FAILED_STATUSES = new Set(["error", "too-large"]);

/** Remove every page + vector of a college whose website was removed on the admin page. */
async function purgeCollege(env, collegeId) {
  const store = forCollege(env, collegeId);
  const pages = await store.listUnseen(`purge-${Date.now()}`); // no page was seen in this run => all pages
  for (const page of pages) await store.deletePage(page);
  return pages.length;
}

/**
 * Sync one college. Returns a summary; never throws for single-page failures (they are listed).
 * log(line) receives progress lines.
 */
export async function syncCollege(env, collegeId, { log = console.log } = {}) {
  const college = assertCollegeId(collegeId);
  const runs = runsFor(env, college);
  const site = await runs.getSite();
  if (!site) throw new Error(`${college} is not in the colleges table. Save its website on the admin page first.`);
  const before = { upserted: env.VECTORIZE.counts?.upserted || 0, deleted: env.VECTORIZE.counts?.deleted || 0, chunks: env.DB.counts?.chunksWritten || 0 };
  const started = Date.now();

  let summary;
  if (!site.startUrls.length) {
    log(`${college}: no website saved, removing its indexed pages`);
    const removed = await purgeCollege(env, college);
    summary = { college, pagesWritten: 0, pagesUnchanged: 0, pagesDeleted: removed, failed: [], note: "website removed" };
  } else {
    log(`${college}: crawling ${site.startUrls.join(", ")}`);
    const runId = `${college}-${Date.now().toString(36)}`;
    await runs.createRun(runId, "crawl", "laptop");
    let stats;
    try {
      let state = await setupRun(env, runId, college);
      for (let step = 0; !state.done && step < LIMITS.maxSteps; step++) {
        state = await crawlStep(env, runId, college, state);
        const counts = await runs.countItems(runId);
        const done = Object.entries(counts).filter(([k]) => k !== "pending").reduce((n, [, v]) => n + v, 0);
        log(`${college}: ${done} done, ${counts.pending || 0} queued (saved ${counts.saved || 0}, unchanged ${counts.unchanged || 0})`);
      }
      stats = await finalizeRun(env, runId, college);
    } catch (error) {
      stats = await finalizeRun(env, runId, college, { failed: true, error: error.message });
      stats.error = error.message;
    }
    summary = {
      college,
      pagesWritten: stats.counts.saved || 0,
      pagesUnchanged: stats.counts.unchanged || 0,
      pagesDeleted: stats.deleted,
      deletionSkipped: stats.deletionSkipped,
      skippedStudentData: stats.counts["student-data"] || 0,
      failed: (stats.notes || []).filter((n) => FAILED_STATUSES.has(n.status)).map((n) => ({ url: n.url, reason: n.note || n.status })),
      error: stats.error || null,
      index: stats.index,
    };
  }
  summary.chunksWritten = (env.DB.counts?.chunksWritten || 0) - before.chunks;
  summary.vectorsWritten = (env.VECTORIZE.counts?.upserted || 0) - before.upserted;
  summary.vectorsDeleted = (env.VECTORIZE.counts?.deleted || 0) - before.deleted;
  summary.seconds = Math.round((Date.now() - started) / 1000);
  const index = await forCollege(env, college).stats();
  summary.totals = { pages: Number(index?.pages || 0), chunks: Number(index?.chunks || 0) };
  await runs.markSynced({ ...summary, failed: summary.failed.slice(0, 50) });
  return summary;
}

export function formatSummary(s) {
  const lines = [
    "",
    `=== ${s.college} sync ${s.error ? "STOPPED" : "finished"} in ${s.seconds}s ===`,
    `Pages written:   ${s.pagesWritten}   (unchanged, skipped: ${s.pagesUnchanged}; removed: ${s.pagesDeleted})`,
    `Chunks written:  ${s.chunksWritten}`,
    `Vectors written: ${s.vectorsWritten}   (deleted: ${s.vectorsDeleted})`,
    `Now indexed:     ${s.totals.pages} pages, ${s.totals.chunks} chunks`,
  ];
  if (s.skippedStudentData) lines.push(`Skipped (looked like student data): ${s.skippedStudentData}`);
  if (s.deletionSkipped) lines.push(`Old pages kept: ${s.deletionSkipped}`);
  if (s.error) lines.push(`Error: ${s.error}`);
  lines.push(s.failed.length ? `Failed pages (${s.failed.length}):` : "Failed pages: none");
  for (const f of s.failed) lines.push(`  - ${f.url}  (${f.reason})`);
  return lines.join("\n");
}

function parseArgs(argv) {
  const args = { all: false, college: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--all") args.all = true;
    else if (argv[i] === "--college") args.college = String(argv[++i] || "").toUpperCase();
    else if (argv[i].startsWith("--college=")) args.college = argv[i].slice(10).toUpperCase();
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.all && !args.college) {
    console.error("Usage: npm run sync -- --college DBIT   or   npm run sync -- --all");
    process.exit(2);
  }
  loadDotEnv();
  const config = readWranglerConfig();
  const env = createSyncEnv({
    accountId: process.env.CF_ACCOUNT_ID,
    apiToken: process.env.CF_API_TOKEN,
    databaseId: process.env.CF_D1_DATABASE_ID || config.databaseId,
    indexName: process.env.CF_VECTORIZE_INDEX || config.indexName,
    minScore: config.minScore,
  });
  const colleges = args.all ? await listSiteCollegeIds(env) : [assertCollegeId(args.college)];
  if (!colleges.length) {
    console.log("No colleges in the D1 colleges table yet. Save a website on the admin page first.");
    return;
  }
  let failures = 0;
  for (const college of colleges) {
    try {
      const summary = await syncCollege(env, college);
      console.log(formatSummary(summary));
      if (summary.error) failures++;
    } catch (error) {
      failures++;
      console.error(`\n=== ${college} sync FAILED: ${error.message}`);
    }
  }
  if (colleges.length > 1) console.log(`\nSynced ${colleges.length - failures} of ${colleges.length} colleges.`);
  process.exitCode = failures ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
