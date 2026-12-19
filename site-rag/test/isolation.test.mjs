// College isolation: a question answered only by College A's website, asked for College B,
// must get "This information is not on the website." and must never surface a College A URL.
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeEnv, registerCloudflareStub } from "./support/fake-env.mjs";

registerCloudflareStub();
const { default: worker } = await import("../src/index.mjs");
const { embed } = await import("../src/ai.mjs");
const { embeddingInput, forCollege } = await import("../src/store.mjs");
const { NOT_ON_WEBSITE } = await import("../src/config.mjs");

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
    const a = await call(env, "/ask", { collegeId: "COLA", question: QUESTION });
    assert.equal(a.status, 200);
    assert.equal(a.body.found, true);
    assert.match(a.body.formatted, /90,000/);
    assert.ok(a.body.sources.some((s) => s.url === A_URL));

    const b = await call(env, "/ask", { collegeId: "COLB", question: QUESTION });
    assert.equal(b.status, 200);
    assert.equal(b.body.found, false);
    assert.equal(b.body.formatted, NOT_ON_WEBSITE);
    assert.ok(!JSON.stringify(b.body).includes("college-a.example"), "College A URL leaked to College B");

    const search = await call(env, "/search", { collegeId: "COLB", question: QUESTION });
    assert.ok(!JSON.stringify(search.body).includes("college-a.example"), "College A chunk leaked via /search");

    // Every vector query was filtered by college, and every pages/chunks SQL had college_id = ?
    assert.ok(env.VECTORIZE.queries.length >= 3);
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
  assert.equal((await call(env, "/ask", { question: QUESTION })).status, 400);
  assert.equal((await call(env, "/search", { collegeId: "cola", question: QUESTION })).status, 400);
  assert.equal((await call(env, "/search", { collegeId: "COLA' OR 1=1 --", question: QUESTION })).status, 400);
  assert.equal((await call(env, "/ask", { collegeId: "COLA", question: QUESTION }, "wrong")).status, 401);
  assert.throws(() => forCollege(env, undefined), /college_id is required/);
});

test("sync starts one run per college at a time", async () => {
  const env = createFakeEnv();
  const first = await call(env, "/sites/sync", { collegeId: "COLA", urls: ["https://college-a.example/"] });
  assert.equal(first.status, 202);
  const second = await call(env, "/sites/sync", { collegeId: "COLA" });
  assert.equal(second.status, 409);
  const other = await call(env, "/sites/sync", { collegeId: "COLB", urls: ["https://college-b.example/"] });
  assert.equal(other.status, 202);
  assert.deepEqual(env.CRAWL_WORKFLOW.created.map((c) => c.params.collegeId), ["COLA", "COLB"]);
});
