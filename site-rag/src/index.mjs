// Query Worker (Cloudflare Free plan): light work only. Crawling, PDF parsing and OCR run on a
// laptop with `npm run sync` (sync.js), which writes to the same D1 + Vectorize.
//
//   GET  /health
//   POST /query            { collegeId, question, topK? } -> chunks + source URLs for that college only
//   POST /transcribe       raw audio bytes -> Whisper text (WhatsApp voice notes; nothing stored)
//   POST /colleges         { collegeId, name?, urls[] } save the website(s) the next sync will crawl
//   GET  /colleges         every college: website, last synced, page + chunk counts (admin page)
//   GET  /colleges/status?collegeId=X
//
// Every data route takes collegeId and goes through forCollege(); there is no unscoped search.

import { LIMITS } from "./config.mjs";
import { embed, transcribe } from "./ai.mjs";
import { listSiteCollegeIds, runsFor } from "./runs.mjs";
import { assertCollegeId, forCollege } from "./store.mjs";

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
  if (!Array.isArray(urls) || urls.length > 3) throw new Error("Send 0 to 3 website URLs.");
  return [...new Set(urls.map((raw) => {
    const url = new URL(String(raw).trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`Not a web URL: ${raw}`);
    url.hash = "";
    return url.toString();
  }))];
}

/** Retrieve the top chunks for one college. minScore drops weak matches (tune MIN_SCORE). */
export async function searchCollege(env, collegeId, question, topK = LIMITS.topK) {
  const store = forCollege(env, collegeId);
  const [vector] = await embed(env, [question]);
  return store.search(vector, { topK, minScore: Number(env.MIN_SCORE || 0.45) });
}

async function collegeStatus(env, collegeId) {
  const [site, index] = await Promise.all([runsFor(env, collegeId).getSite(), forCollege(env, collegeId).stats()]);
  return {
    collegeId,
    name: site?.name || "",
    websiteUrls: site?.startUrls || [],
    lastSyncedAt: site?.lastSyncedAt || null,
    lastSync: site?.lastSync || null,
    pages: Number(index?.pages || 0),
    chunks: Number(index?.chunks || 0),
  };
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
    return json(await transcribe(env, bytes)); // bytes go out of scope here; nothing is stored
  }

  if (request.method === "GET" && path === "/colleges") {
    const colleges = [];
    for (const collegeId of await listSiteCollegeIds(env)) colleges.push(await collegeStatus(env, collegeId));
    return json({ colleges });
  }
  if (request.method === "GET" && path === "/colleges/status") {
    return json(await collegeStatus(env, assertCollegeId(url.searchParams.get("collegeId"))));
  }

  if (request.method !== "POST") return json({ error: "Not found." }, 404);
  const body = await readJson(request);
  const collegeId = assertCollegeId(body.collegeId);

  if (path === "/colleges") {
    // Only records where to crawl; the crawl itself runs on the laptop (npm run sync).
    await runsFor(env, collegeId).saveSite(validStartUrls(body.urls || []), { name: body.name });
    return json(await collegeStatus(env, collegeId));
  }

  if (path === "/query") {
    const question = String(body.question || "").trim().slice(0, MAX_QUESTION_CHARS);
    if (!question) return json({ error: "Send a question." }, 400);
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
};
