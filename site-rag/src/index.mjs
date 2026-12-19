// HTTP API (called server-to-server by the Netlify bot/admin) + weekly cron.
// Every data route takes collegeId and goes through forCollege(); there is no unscoped search.

import { LIMITS, NOT_ON_WEBSITE } from "./config.mjs";
import { answerFromChunks, embed, transcribe } from "./ai.mjs";
import { listSiteCollegeIds, runsFor } from "./runs.mjs";
import { assertCollegeId, forCollege } from "./store.mjs";

export { CrawlWorkflow } from "./workflow.mjs";

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_QUESTION_CHARS = 1000;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

function authorized(request, env) {
  const expected = env.SITE_RAG_TOKEN || "";
  const given = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

function validStartUrls(urls) {
  if (!Array.isArray(urls) || !urls.length || urls.length > 3) throw new Error("Send 1 to 3 website URLs.");
  return [...new Set(urls.map((raw) => {
    const url = new URL(String(raw).trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`Not a web URL: ${raw}`);
    url.hash = "";
    return url.toString();
  }))];
}

export async function startRun(env, collegeId, { mode = "crawl", trigger = "manual" } = {}) {
  const runs = runsFor(env, collegeId);
  const active = await runs.activeRun();
  if (active) return { started: false, reason: "A run is already in progress.", run: active };
  const runId = `${collegeId}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  await runs.createRun(runId, mode, trigger);
  try {
    await env.CRAWL_WORKFLOW.create({ id: runId, params: { runId, collegeId, mode } });
  } catch (error) {
    await runs.updateRun(runId, { status: "failed", error: error.message, finished: true });
    throw error;
  }
  return { started: true, runId };
}

/** Retrieve the top chunks for one college. minScore drops weak matches (tune MIN_SCORE). */
export async function searchCollege(env, collegeId, question, topK = LIMITS.topK) {
  const store = forCollege(env, collegeId);
  const [vector] = await embed(env, [question]);
  return store.search(vector, { topK, minScore: Number(env.MIN_SCORE || 0.45) });
}

function formatAnswer(result) {
  if (!result.found) return NOT_ON_WEBSITE;
  return `${result.answer}\n\n${result.sources.map((s) => `Source: ${s.url}`).join("\n")}`;
}

async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 64 * 1024) throw new Error("Request body is too large.");
  return request.json();
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "POST" && path === "/transcribe") {
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > MAX_AUDIO_BYTES) return json({ error: "Audio is too large." }, 413);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) return json({ error: "Send the audio bytes as the request body." }, 400);
    const result = await transcribe(env, bytes); // bytes go out of scope here; nothing is stored
    return json(result);
  }

  if (request.method === "GET" && path === "/sites/status") {
    const collegeId = assertCollegeId(url.searchParams.get("collegeId"));
    const runs = runsFor(env, collegeId);
    const [site, run, index] = await Promise.all([runs.getSite(), runs.latestRun(), forCollege(env, collegeId).stats()]);
    let progress = null;
    if (run && (run.status === "running" || run.status === "queued")) progress = await runs.countItems(run.id);
    return json({
      collegeId,
      site,
      index,
      run: run && { ...run, stats: run.stats ? JSON.parse(run.stats) : null },
      progress,
    });
  }

  if (request.method !== "POST") return json({ error: "Not found." }, 404);
  const body = await readJson(request);
  const collegeId = assertCollegeId(body.collegeId);

  if (path === "/sites/sync") {
    if (body.urls) await runsFor(env, collegeId).saveSite(validStartUrls(body.urls));
    if (!(await runsFor(env, collegeId).getSite())) return json({ error: "No website saved for this college yet." }, 400);
    const result = await startRun(env, collegeId, { trigger: "admin" });
    return json(result, result.started ? 202 : 409);
  }
  if (path === "/sites/reindex") {
    const result = await startRun(env, collegeId, { mode: "reindex", trigger: "admin" });
    return json(result, result.started ? 202 : 409);
  }
  if (path === "/sites/remove") {
    const result = await startRun(env, collegeId, { mode: "purge", trigger: "admin" });
    return json(result, result.started ? 202 : 409);
  }

  const question = String(body.question || "").trim().slice(0, MAX_QUESTION_CHARS);
  if (!question) return json({ error: "Send a question." }, 400);

  if (path === "/search") {
    const [matches, index] = await Promise.all([
      searchCollege(env, collegeId, question, Math.min(Number(body.topK) || LIMITS.topK, 10)),
      forCollege(env, collegeId).stats(),
    ]);
    return json({
      collegeId,
      indexedPages: Number(index?.pages || 0),
      matches: matches.map(({ title, url: source, text, score }) => ({ title, url: source, text, score })),
    });
  }
  if (path === "/ask") {
    const matches = await searchCollege(env, collegeId, question);
    const result = await answerFromChunks(env, question, matches);
    return json({ collegeId, ...result, formatted: formatAnswer(result) });
  }
  return json({ error: "Not found." }, 404);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health") return json({ ok: true });
    if (!authorized(request, env)) return json({ error: "Unauthorized." }, 401);
    try {
      return await route(request, env);
    } catch (error) {
      const clientError = /college_id|Send |URL|too large|Unexpected token|JSON/i.test(error.message);
      if (!clientError) console.error("site-rag request failed", pathname, error.message);
      return json({ error: clientError ? error.message : "Request failed." }, clientError ? 400 : 500);
    }
  },

  // Weekly re-crawl of every saved site. Unchanged pages (same content_hash) are skipped.
  async scheduled(_controller, env, ctx) {
    for (const collegeId of await listSiteCollegeIds(env)) {
      ctx.waitUntil(startRun(env, collegeId, { trigger: "weekly" }).catch((error) =>
        console.error("weekly crawl start failed", collegeId, error.message)));
    }
  },
};
