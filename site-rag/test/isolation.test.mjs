// College isolation: a question answered only by College A's website, asked for College B,
// must get "This information is not on the website." and must never surface a College A URL.
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeEnv, registerCloudflareStub } from "./support/fake-env.mjs";

registerCloudflareStub();
const { default: worker } = await import("../src/index.mjs");
const { embed } = await import("../src/ai.mjs");
const { embeddingInput, forCollege } = await import("../src/store.mjs");

const A_URL = "https://college-a.example/hostel.html";
const B_URL = "https://college-b.example/library.html";
const QUESTION = "What is the girls hostel fee?";

async function seed(env) {
  for (const [college, url, title, text] of [
    ["COLA", A_URL, "Hostel", "The girls hostel fee is Rs 90,000 per year including mess."],
    ["COLB", B_URL, "Library", "Library timings are 9 am to 6 pm on weekdays. Books can be issued for 14 days."],
  ]) {
    const store = forCollege(env, college);
    const vectors = await embed(env, [embeddingInput(title, text)]);
    const page = { id: await store.pageIdFor(url), url, title, type: "html", contentHash: "h", fetchedAt: new Date().toISOString() };
    await store.savePage(page, [text], vectors, { runId: "seed" });
  }
}

async function call(env, path, body, token = "test-token") {
  const response = await worker.fetch(new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), env);
  return { status: response.status, body: await response.json() };
}

for (const honorFilters of [true, false]) {
  test(`College B never gets College A's answer (vector filters ${honorFilters ? "honored" : "IGNORED"})`, async () => {
    const env = createFakeEnv({ honorFilters });
    await seed(env);

    // Positive control: the question IS answerable for College A, so the test can detect leaks.
    const a = await call(env, "/query", { collegeId: "COLA", question: QUESTION });
    assert.equal(a.status, 200);
    assert.ok(a.body.matches.some((m) => m.url === A_URL && /90,000/.test(m.text)));

    const b = await call(env, "/query", { collegeId: "COLB", question: QUESTION });
    assert.equal(b.status, 200);
    assert.ok(!JSON.stringify(b.body).includes("college-a.example"), "College A chunk leaked to College B via /query");
    assert.ok(!b.body.matches.some((m) => /90,000/.test(m.text)));

    // Every vector query was filtered by college, and every pages/chunks SQL had college_id = ?
    assert.ok(env.VECTORIZE.queries.length >= 2);
    for (const q of env.VECTORIZE.queries) {
      assert.ok(q.filter?.college_id, "vector query without college filter");
      assert.equal(q.namespace, q.filter.college_id);
    }
    for (const sql of env.DB.log.filter((s) => /\b(pages|chunks)\b/i.test(s))) {
      if (/^\s*INSERT INTO (pages|chunks) \([^)]*college_id/i.test(sql)) continue; // writes college_id
      assert.match(sql, /college_id = \?/, `unscoped SQL: ${sql}`);
    }
  });
}

test("requests without a valid college or token are refused", async () => {
  const env = createFakeEnv();
  await seed(env);
  assert.equal((await call(env, "/query", { question: QUESTION })).status, 400);
  assert.equal((await call(env, "/query", { collegeId: "cola", question: QUESTION })).status, 400);
  assert.equal((await call(env, "/query", { collegeId: "COLA' OR 1=1 --", question: QUESTION })).status, 400);
  assert.equal((await call(env, "/query", { collegeId: "COLA", question: QUESTION }, "wrong")).status, 401);
  assert.throws(() => forCollege(env, undefined), /college_id is required/);
});

test("the Worker only records websites; it never crawls (crawling is the laptop sync)", async () => {
  const env = createFakeEnv();
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => (fetched.push(String(url)), new Response("", { status: 500 }));
  try {
    const saved = await call(env, "/colleges", { collegeId: "COLA", name: "College A", urls: ["https://college-a.example/"] });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.websiteUrls, ["https://college-a.example/"]);
    assert.equal(saved.body.lastSyncedAt, null);
    assert.equal(saved.body.pages, 0);
    await call(env, "/colleges", { collegeId: "COLB", urls: ["https://college-b.example/"] });
    const list = await worker.fetch(new Request("https://worker.test/colleges", { headers: { Authorization: "Bearer test-token" } }), env);
    assert.deepEqual((await list.json()).colleges.map((c) => c.collegeId), ["COLA", "COLB"]);
    const cleared = await call(env, "/colleges", { collegeId: "COLA", urls: [] });
    assert.deepEqual(cleared.body.websiteUrls, []);
    assert.deepEqual(fetched, [], "the Worker fetched a website");
    for (const path of ["/sites/sync", "/ask", "/search"]) {
      assert.equal((await call(env, path, { collegeId: "COLA", question: QUESTION })).status, 404, path);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
