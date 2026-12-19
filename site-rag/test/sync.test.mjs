// sync.js end to end: the laptop sync talks to a fake Cloudflare REST API (D1 query/batch,
// Vectorize v2 upsert/delete_by_ids, Workers AI run) backed by the same in-memory fakes the Worker
// tests use, and crawls a fake college website. Then the query Worker reads what the sync wrote.
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeAi, createFakeD1, createFakeVectorize, registerCloudflareStub } from "./support/fake-env.mjs";
import { createFakeSite } from "./support/fake-site.mjs";
import { readFileSync } from "node:fs";

registerCloudflareStub();
const { LIMITS } = await import("../src/config.mjs");
const { createSyncEnv, formatSummary, readWranglerConfig, syncCollege } = await import("../sync.js");
const { runsFor } = await import("../src/runs.mjs");
const { default: worker } = await import("../src/index.mjs");

LIMITS.minDelayMs = 0;

/** A fake api.cloudflare.com for one account. */
function fakeCloudflare() {
  const D1 = createFakeD1();
  const VECTORIZE = createFakeVectorize();
  const AI = createFakeAi();
  const calls = [];
  const ok = (result) => Response.json({ success: true, errors: [], result });
  const runSql = ({ sql, params = [] }) => {
    const statement = D1.sqlite.prepare(sql);
    if (/^\s*(SELECT|WITH)\b/i.test(sql)) return { results: statement.all(...params).map((r) => ({ ...r })), success: true, meta: {} };
    const info = statement.run(...params);
    return { results: [], success: true, meta: { changes: Number(info.changes) } };
  };
  async function fetchImpl(url, init = {}) {
    const { pathname } = new URL(url);
    calls.push(pathname);
    assert.equal(init.headers.Authorization, "Bearer test-api-token");
    assert.match(pathname, /^\/client\/v4\/accounts\/acct123\//);
    const body = init.body;
    if (/\/d1\/database\/db-1\/query$/.test(pathname)) {
      const json = JSON.parse(body);
      if (json.batch) {
        D1.sqlite.exec("BEGIN");
        try {
          const results = json.batch.map(runSql);
          D1.sqlite.exec("COMMIT");
          return ok(results);
        } catch (error) {
          D1.sqlite.exec("ROLLBACK");
          return Response.json({ success: false, errors: [{ code: 7500, message: error.message }] }, { status: 400 });
        }
      }
      return ok([runSql(json)]);
    }
    if (/\/vectorize\/v2\/indexes\/college-site-rag\/upsert$/.test(pathname)) {
      assert.equal(init.headers["Content-Type"], "application/x-ndjson");
      await VECTORIZE.upsert(String(body).trim().split("\n").map((line) => JSON.parse(line)));
      return ok({ mutationId: "m" });
    }
    if (/\/vectorize\/v2\/indexes\/college-site-rag\/delete_by_ids$/.test(pathname)) {
      await VECTORIZE.deleteByIds(JSON.parse(body).ids);
      return ok({ mutationId: "m" });
    }
    const ai = pathname.match(/\/ai\/run\/(.+)$/);
    if (ai) return ok(await AI.run(ai[1], JSON.parse(body)));
    return Response.json({ success: false, errors: [{ code: 404, message: "unknown" }] }, { status: 404 });
  }
  return { D1, VECTORIZE, AI, calls, fetchImpl };
}

function makeSyncEnv(cf) {
  return createSyncEnv({
    accountId: "acct123", apiToken: "test-api-token", databaseId: "db-1", indexName: "college-site-rag",
    minScore: "0.3", fetchImpl: cf.fetchImpl, minIntervalMs: 0,
  });
}

test("wrangler.jsonc gives the sync the same D1 + index as the Worker, and has no paid-plan settings", () => {
  const config = readWranglerConfig();
  assert.match(config.databaseId, /^[0-9a-f-]{36}$/);
  assert.equal(config.indexName, "college-site-rag");
  const raw = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  assert.doesNotMatch(raw, /cpu_ms|workflows|crons/);
});

test("laptop sync: first run writes, re-run skips unchanged, removed pages are deleted, failures are listed", async () => {
  const cf = fakeCloudflare();
  const site = createFakeSite();
  const realFetch = globalThis.fetch;
  const fetchSite = async (url, init) => {
    if (String(url).endsWith("/contact.html") && site.contactDown) return new Response("oops", { status: 500 });
    return site.fetch(url, init);
  };
  globalThis.fetch = fetchSite;
  try {
    // The website comes from the D1 colleges table (saved by the admin page through the Worker).
    await runsFor({ DB: cf.D1 }, "COLA").saveSite(["https://college-a.example/"], { name: "College A" });
    const env = makeSyncEnv(cf);
    const lines = [];

    const first = await syncCollege(env, "COLA", { log: (l) => lines.push(l) });
    assert.equal(first.pagesWritten, 5);
    assert.ok(first.chunksWritten >= 5);
    assert.equal(first.vectorsWritten, first.chunksWritten);
    assert.deepEqual(first.failed, []);
    assert.equal(first.totals.pages, 5);
    // Only pages/chunks/colleges went to D1: the crawl queue stayed on the laptop.
    const remoteTables = cf.D1.sqlite.prepare("SELECT COUNT(*) AS n FROM crawl_queue").get().n;
    assert.equal(remoteTables, 0);
    for (const [id, v] of cf.VECTORIZE.vectors) {
      assert.ok(id.startsWith("COLA-"));
      assert.deepEqual(v.metadata, { college_id: "COLA", url: v.metadata.url });
    }
    assert.ok(lines.some((l) => /COLA: crawling https:\/\/college-a\.example\//.test(l)));

    // Re-run: nothing changed -> nothing written, nothing re-embedded.
    const embedsBefore = cf.AI.calls.filter((m) => m.includes("bge")).length;
    const second = await syncCollege(env, "COLA", { log: () => {} });
    assert.equal(second.pagesWritten, 0);
    assert.equal(second.chunksWritten, 0);
    assert.equal(second.vectorsWritten, 0);
    assert.equal(second.pagesUnchanged, 5);
    assert.equal(cf.AI.calls.filter((m) => m.includes("bge")).length, embedsBefore);

    // Changed page + removed page + a page that errors.
    site.pages["/about.html"].body = site.layout("About College A", "<h1>About</h1><p>College A was founded in 2001. NAAC grade A+ in 2025.</p>");
    delete site.pages["/hidden.html"];
    site.contactDown = true;
    const third = await syncCollege(env, "COLA", { log: () => {} });
    assert.equal(third.pagesWritten, 1);
    assert.equal(third.pagesDeleted, 1);
    assert.ok(third.vectorsDeleted >= 1);
    assert.deepEqual(third.failed.map((f) => f.url), ["https://college-a.example/contact.html"]);
    const report = formatSummary(third);
    assert.match(report, /Pages written:\s+1/);
    assert.match(report, /Failed pages \(1\):\n {2}- https:\/\/college-a\.example\/contact\.html {2}\(HTTP 500\)/);

    // The query Worker (bindings) reads what the laptop wrote, and shows when it was synced.
    const workerEnv = { DB: cf.D1, VECTORIZE: cf.VECTORIZE, AI: cf.AI, SITE_RAG_TOKEN: "t", MIN_SCORE: "0.3" };
    const query = await worker.fetch(new Request("https://w.test/query", {
      method: "POST", headers: { Authorization: "Bearer t" }, body: JSON.stringify({ collegeId: "COLA", question: "NAAC grade" }),
    }), workerEnv);
    const result = await query.json();
    assert.ok(result.matches.some((m) => m.url === "https://college-a.example/about.html" && /A\+/.test(m.text)));
    const status = await (await worker.fetch(new Request("https://w.test/colleges/status?collegeId=COLA", {
      headers: { Authorization: "Bearer t" },
    }), workerEnv)).json();
    assert.ok(status.lastSyncedAt);
    assert.equal(status.pages, 4);
    assert.equal(status.lastSync.pagesWritten, 1);

    // Website removed on the admin page -> the next sync removes everything for that college only.
    await runsFor({ DB: cf.D1 }, "COLB").saveSite([]);
    await runsFor({ DB: cf.D1 }, "COLA").saveSite([]);
    const purge = await syncCollege(env, "COLA", { log: () => {} });
    assert.equal(purge.pagesDeleted, 4);
    assert.equal(purge.totals.pages, 0);
    assert.equal(cf.VECTORIZE.vectors.size, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("sync refuses to run without credentials or for an unknown college", async () => {
  assert.throws(() => createSyncEnv({ databaseId: "db-1", indexName: "i" }), /CF_ACCOUNT_ID and CF_API_TOKEN/);
  const cf = fakeCloudflare();
  await assert.rejects(syncCollege(makeSyncEnv(cf), "NOPE"), /not in the colleges table/);
  await assert.rejects(syncCollege(makeSyncEnv(cf), "dbit; drop"), /college_id/);
});
