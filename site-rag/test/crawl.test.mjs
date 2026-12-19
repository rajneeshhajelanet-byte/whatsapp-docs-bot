import test from "node:test";
import assert from "node:assert/strict";
import { createFakeEnv, registerCloudflareStub } from "./support/fake-env.mjs";
import { createFakeSite } from "./support/fake-site.mjs";

registerCloudflareStub();
const { LIMITS } = await import("../src/config.mjs");
const { crawlStep, finalizeRun, setupRun } = await import("../src/crawl.mjs");
const { runsFor } = await import("../src/runs.mjs");

LIMITS.minDelayMs = 0; // the 1 s politeness delay is covered by the SiteFetcher unit test

async function crawl(env, collegeId, n) {
  const runId = `${collegeId}-run${n}`;
  await runsFor(env, collegeId).createRun(runId, "crawl", "test");
  let state = await setupRun(env, runId, collegeId);
  for (let i = 0; i < 50 && !state.done; i++) state = await crawlStep(env, runId, collegeId, state);
  return finalizeRun(env, runId, collegeId);
}

const embedCalls = (env) => env.AI.calls.filter((m) => m.includes("bge")).length;
const pages = (env) => env.DB.sqlite.prepare("SELECT url, type, content_hash FROM pages WHERE college_id = 'COLA' ORDER BY url").all();
const chunkText = (env, path) => env.DB.sqlite
  .prepare("SELECT group_concat(text, ' ') AS t FROM chunks WHERE college_id = 'COLA' AND url = ?")
  .get(`https://college-a.example${path}`)?.t || "";

test("first crawl, unchanged re-crawl, then changed/removed pages", async () => {
  const site = createFakeSite();
  const realFetch = globalThis.fetch;
  globalThis.fetch = site.fetch;
  const env = createFakeEnv();
  try {
    await runsFor(env, "COLA").saveSite(["https://college-a.example/"]);

    // ---- run 1
    const stats1 = await crawl(env, "COLA", 1);
    const urls = pages(env).map((p) => p.url);
    assert.deepEqual(urls, [
      "https://college-a.example/",
      "https://college-a.example/about.html",
      "https://college-a.example/contact.html",
      "https://college-a.example/docs/fees.pdf",
      "https://college-a.example/hidden.html", // only in sitemap.xml
    ]);
    assert.equal(pages(env).find((p) => p.url.endsWith(".pdf")).type, "pdf");
    assert.match(chunkText(env, "/docs/fees.pdf"), /Tuition fee for B\.Tech is Rs 1,50,000/);
    // robots.txt, login/result paths and other sites are never requested
    const requested = site.requested.map((r) => r.url);
    assert.ok(!requested.some((u) => u.includes("/private/")), "fetched a robots-disallowed URL");
    assert.ok(!requested.some((u) => u.includes("/results.html")), "fetched a denied URL");
    assert.ok(!requested.some((u) => u.includes("other.example")), "left the site");
    // per-student merit list is skipped
    assert.equal(stats1.counts["student-data"], 1);
    assert.ok(stats1.notes.some((n) => n.url.endsWith("/notice.html") && n.status === "student-data"));
    // menus/footers/template text removed from inner pages; homepage keeps its footer (address)
    assert.doesNotMatch(chunkText(env, "/about.html"), /Admissions open for 2027|Kurla West|Fee structure\b.*Staff/);
    assert.match(chunkText(env, "/about.html"), /founded in 2001/);
    assert.match(chunkText(env, "/"), /Kurla West, Mumbai 400070/);
    // every chunk keeps url; every vector is prefixed + tagged with the college
    assert.ok(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM chunks WHERE url = '' OR college_id <> 'COLA'").get().n === 0);
    assert.ok(env.VECTORIZE.vectors.size >= 5);
    for (const [id, v] of env.VECTORIZE.vectors) {
      assert.ok(id.startsWith("COLA-"), id);
      assert.deepEqual(Object.keys(v.metadata).sort(), ["college_id", "url"]);
      assert.equal(v.metadata.college_id, "COLA");
      assert.equal(v.namespace, "COLA");
    }
    const afterRun1 = embedCalls(env);

    // ---- run 2: nothing changed -> nothing re-embedded
    const stats2 = await crawl(env, "COLA", 2);
    assert.equal(embedCalls(env), afterRun1, "unchanged pages were re-embedded");
    assert.equal(stats2.counts.saved || 0, 0);
    assert.equal(stats2.deleted, 0);
    assert.equal(pages(env).length, 5);

    // ---- run 3: about.html changed, hidden.html removed from the site
    site.pages["/about.html"].body = site.layout("About College A", "<h1>About</h1><p>College A was founded in 2001. NAAC accredited with grade A+ in 2025.</p>");
    delete site.pages["/hidden.html"];
    const vectorsBefore = [...env.VECTORIZE.vectors.keys()];
    const stats3 = await crawl(env, "COLA", 3);
    assert.equal(stats3.counts.saved, 1);
    assert.equal(embedCalls(env), afterRun1 + 1, "exactly one page should be re-embedded");
    assert.match(chunkText(env, "/about.html"), /NAAC accredited with grade A\+/);
    assert.equal(stats3.deleted, 1);
    assert.ok(!pages(env).some((p) => p.url.endsWith("/hidden.html")));
    const hiddenVectors = vectorsBefore.filter((id) => !env.VECTORIZE.vectors.has(id));
    assert.ok(hiddenVectors.length >= 1, "vectors of the removed page should be deleted");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a site that is down does not wipe the index", async () => {
  const site = createFakeSite();
  const realFetch = globalThis.fetch;
  globalThis.fetch = site.fetch;
  const env = createFakeEnv();
  try {
    await runsFor(env, "COLA").saveSite(["https://college-a.example/"]);
    await crawl(env, "COLA", 1);
    const before = pages(env).length;
    globalThis.fetch = async () => new Response("maintenance", { status: 503 });
    const stats = await crawl(env, "COLA", 2);
    assert.equal(pages(env).length, before);
    assert.equal(stats.deleted, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});
