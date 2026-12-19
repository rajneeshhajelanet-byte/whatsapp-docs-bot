// Client for the college-site-rag Cloudflare Worker (site-rag/). Server-side only.
// Every call that touches indexed data takes a college code and refuses to run without one:
// there is no way to search across colleges from here.

import { INSTITUTE_CODE_PATTERN } from "./data.mjs";

export const NOT_ON_WEBSITE = "This information is not on the website.";

export function siteRagConfigured() {
  return Boolean(process.env.SITE_RAG_URL && process.env.SITE_RAG_TOKEN);
}

function requireCollege(collegeCode) {
  if (typeof collegeCode !== "string" || !INSTITUTE_CODE_PATTERN.test(collegeCode)) {
    throw new Error("A college code is required for every website index call.");
  }
  return collegeCode;
}

async function call(path, { method = "POST", json, body, contentType, timeoutMs = 20_000 } = {}) {
  if (!siteRagConfigured()) throw new Error("SITE_RAG_URL / SITE_RAG_TOKEN are not configured.");
  const url = new URL(path, process.env.SITE_RAG_URL.replace(/\/?$/, "/"));
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.SITE_RAG_TOKEN}`,
      ...(json ? { "Content-Type": "application/json" } : contentType ? { "Content-Type": contentType } : {}),
    },
    body: json ? JSON.stringify(json) : body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 409) {
    throw new Error(data.error || `Website index request failed (${response.status}).`);
  }
  return { status: response.status, ...data };
}

/** Top website chunks for one college. `indexedPages` is 0 when the site was never synced. */
export async function searchSiteRag(collegeCode, question) {
  const collegeId = requireCollege(collegeCode);
  const result = await call("query", { json: { collegeId, question } });
  const matches = (result.matches || []).filter((m) => m && typeof m.text === "string" && typeof m.url === "string");
  return { matches, indexedPages: Number(result.indexedPages || 0) };
}

/**
 * Save a college's website URLs in the Worker's D1 `colleges` table. This does NOT crawl:
 * crawling runs from a laptop with `npm run sync -- --college CODE` (site-rag/sync.js).
 */
export async function saveSiteRagWebsites(collegeCode, urls = [], { name } = {}) {
  const collegeId = requireCollege(collegeCode);
  return call("colleges", { json: name ? { collegeId, name, urls } : { collegeId, urls } });
}

/** Clear a college's websites; its pages are removed on the next laptop sync. */
export async function removeSiteRag(collegeCode) {
  return saveSiteRagWebsites(collegeCode, []);
}

/** { collegeId, name, websiteUrls, lastSyncedAt, lastSync, pages, chunks } for one college. */
export async function siteRagStatus(collegeCode) {
  const collegeId = requireCollege(collegeCode);
  return call(`colleges/status?collegeId=${encodeURIComponent(collegeId)}`, { method: "GET" });
}

/** Status of every college in the index (super admin only). */
export async function listSiteRagColleges() {
  const result = await call("colleges", { method: "GET" });
  return Array.isArray(result.colleges) ? result.colleges : [];
}

/** Whisper transcription. The audio is sent once and not stored by the Worker. */
export async function transcribeAudio(bytes) {
  return call("transcribe", { body: bytes, contentType: "application/octet-stream", timeoutMs: 90_000 });
}
