// One institute's crawl, split into Workflow-sized pieces: setupRun, crawlStep (repeated), finalizeRun.

import { IMAGE_HINT, IMAGE_JUNK, LIMITS } from "./config.mjs";
import { embed, ocrImage } from "./ai.mjs";
import { parseSitemap, SiteFetcher } from "./fetcher.mjs";
import { parseHtml } from "./html.mjs";
import { extractPdf } from "./pdf.mjs";
import { runsFor } from "./runs.mjs";
import { embeddingInput, forCollege } from "./store.mjs";
import { chunkText, commonLines, normalizeText, removeLines, sha256Hex, studentDataReason } from "./text.mjs";
import { fileNameTitle, isDenied, kindFromContentType, kindFromUrl, normalizeUrl, siteScope } from "./urls.mjs";

const decode = (bytes) => new TextDecoder("utf-8", { fatal: false }).decode(bytes);

const maxBytesFor = (kind) =>
  kind === "pdf" ? LIMITS.maxPdfBytes : kind === "image" ? LIMITS.maxImageBytes : LIMITS.maxHtmlBytes;

/** Links on a page worth queueing: html/pdf pages, plus images that look like notices or tables. */
function discoveredItems(parsed) {
  const items = [];
  for (const [url, text] of parsed.links) {
    if (isDenied(url)) continue;
    const kind = kindFromUrl(url);
    if (kind === "skip") continue;
    if (kind === "image") {
      if (IMAGE_HINT.test(`${url} ${text}`) && !IMAGE_JUNK.test(url)) items.push({ url, kind, hint: text });
      continue;
    }
    items.push({ url, kind, hint: text });
  }
  for (const [url, alt] of parsed.images) if (!isDenied(url)) items.push({ url, kind: "image", hint: alt });
  return items;
}

export async function setupRun(env, runId, collegeId) {
  const runs = runsFor(env, collegeId);
  const site = await runs.getSite();
  if (!site?.startUrls?.length) throw new Error(`No website configured for ${collegeId}`);
  const scope = siteScope(site.startUrls);
  const fetcher = new SiteFetcher(scope);
  const startUrls = site.startUrls.map((u) => normalizeUrl(u, u, scope)).filter(Boolean);
  const seeds = startUrls.map((url) => ({ url, kind: "html", hint: "" }));

  // Sitemaps listed in robots.txt (or /sitemap.xml) seed pages that no menu links to.
  const sitemapQueue = [];
  for (const origin of new Set(startUrls.map((u) => new URL(u).origin))) {
    const listed = await fetcher.sitemaps(origin);
    sitemapQueue.push(...(listed.length ? listed : [`${origin}/sitemap.xml`]));
  }
  for (let fetched = 0; sitemapQueue.length && fetched < 20; fetched++) {
    const sitemapUrl = sitemapQueue.shift();
    if (!fetcher.inScope(sitemapUrl)) continue;
    const res = await fetcher.get(sitemapUrl, { maxBytes: 10 * 1024 * 1024 });
    if (res.status !== 200 || !res.body) continue;
    const { isIndex, locs } = parseSitemap(decode(res.body));
    for (const loc of locs) {
      if (isIndex) {
        sitemapQueue.push(loc);
        continue;
      }
      const url = normalizeUrl(loc, sitemapUrl, scope);
      const kind = url && kindFromUrl(url);
      if (url && (kind === "html" || kind === "pdf") && !isDenied(url)) seeds.push({ url, kind, hint: "" });
    }
  }

  // Template text: lines shared by the homepage and a few inner pages (menus that survived cleanup).
  const samples = [];
  const home = await fetcher.get(startUrls[0], { maxBytes: LIMITS.maxHtmlBytes });
  if (home.status === 200 && home.body && kindFromContentType(home.contentType) === "html") {
    const parsed = parseHtml(decode(home.body), home.url, scope);
    samples.push(parsed.text);
    const inner = parsed.links
      .map(([url]) => url)
      .filter((url) => kindFromUrl(url) === "html" && !startUrls.includes(url) && !isDenied(url))
      .slice(0, 3);
    for (const url of inner) {
      const res = await fetcher.get(url, { maxBytes: LIMITS.maxHtmlBytes });
      if (res.status === 200 && res.body && kindFromContentType(res.contentType) === "html") {
        samples.push(parseHtml(decode(res.body), res.url, scope).text);
      }
    }
  }
  const boilerplate = samples.length >= 3 ? [...commonLines(samples)].slice(0, 500) : [];

  await runs.enqueue(runId, seeds);
  await runs.updateRun(runId, { status: "running" });
  return { startUrls, robots: fetcher.robotsTexts, boilerplate, ocrImages: 0 };
}

/** Process the next batch of queued URLs. Returns updated carried state and whether the queue is empty. */
export async function crawlStep(env, runId, collegeId, state) {
  const runs = runsFor(env, collegeId);
  const store = forCollege(env, collegeId);
  const scope = siteScope(state.startUrls);
  const fetcher = new SiteFetcher(scope, { robotsTexts: state.robots });
  const ctx = {
    env, runId, store, fetcher, scope,
    boilerplate: new Set(state.boilerplate),
    startUrls: new Set(state.startUrls),
    ocrImages: state.ocrImages || 0,
  };
  const counts = await runs.countItems(runId);
  const kept = (counts.saved || 0) + (counts.unchanged || 0);
  if (kept >= LIMITS.maxPagesPerSite) {
    await runs.skipRemaining(runId, `site limit of ${LIMITS.maxPagesPerSite} documents reached`);
    return { ...state, robots: fetcher.robotsTexts, done: true };
  }
  const items = await runs.nextItems(runId, LIMITS.itemsPerStep);
  if (!items.length) return { ...state, robots: fetcher.robotsTexts, done: true };

  const began = Date.now();
  for (const item of items) {
    if (Date.now() - began > LIMITS.stepWallBudgetMs) break;
    let outcome;
    try {
      outcome = await processItem(ctx, item);
    } catch (error) {
      console.error("crawl item failed", collegeId, item.url, error.message);
      outcome = { status: "error", note: error.message };
      const existing = await store.getPageByUrl(item.url);
      if (existing) await store.markSeen(existing.id, runId); // keep the old copy on transient errors
    }
    await runs.setItemStatus(runId, item.url, outcome.status, outcome.note);
    if (outcome.links?.length) await runs.enqueue(runId, outcome.links);
  }
  return { ...state, robots: fetcher.robotsTexts, ocrImages: ctx.ocrImages, done: false };
}

async function processItem(ctx, item) {
  const { store, fetcher, runId, scope } = ctx;
  if (isDenied(item.url)) return { status: "denied" };
  const existing = await store.getPageByUrl(item.url);
  const keepOld = async () => existing && store.markSeen(existing.id, runId);
  if (!(await fetcher.allowed(item.url))) {
    if (fetcher.robotsUnavailable(item.url)) {
      await keepOld(); // site down: keep the indexed copy until a run can read robots.txt
      return { status: "error", note: "robots.txt unavailable" };
    }
    return { status: "robots" }; // really disallowed: not marked seen, so it is removed
  }

  if (item.kind === "image" && ctx.ocrImages >= LIMITS.maxOcrImagesPerRun) {
    await keepOld();
    return { status: "skipped", note: "image OCR limit for this run reached" };
  }

  // Conditional GET for PDFs/images: an unchanged file costs no download, parse or OCR.
  const headers = {};
  if (existing?.validator && item.kind !== "html") {
    const v = JSON.parse(existing.validator);
    if (v.etag) headers["If-None-Match"] = v.etag;
    if (v.lastModified) headers["If-Modified-Since"] = v.lastModified;
  }
  const res = await fetcher.get(item.url, { maxBytes: maxBytesFor(item.kind), headers });
  if (res.status === 304 && existing) {
    await keepOld();
    return { status: "unchanged", note: "304" };
  }
  if (res.skipped) {
    if (/robots/.test(res.skipped)) return { status: "robots", note: res.skipped };
    await keepOld();
    return { status: /larger/.test(res.skipped) ? "too-large" : "skipped", note: res.skipped };
  }
  if (res.status === 404 || res.status === 410) return { status: "gone", note: String(res.status) };
  if (res.status !== 200 || !res.body) {
    await keepOld();
    return { status: "error", note: `HTTP ${res.status}` };
  }

  const finalUrl = normalizeUrl(res.url, res.url, scope);
  if (finalUrl && finalUrl !== item.url) {
    // Redirected inside the site: index it under its final address instead.
    return { status: "redirect", note: finalUrl, links: [{ url: finalUrl, kind: item.kind, hint: item.hint }] };
  }

  const kind = kindFromContentType(res.contentType) || item.kind;
  const sourceHash = await sha256Hex(res.body);
  const validator = res.etag || res.lastModified ? JSON.stringify({ etag: res.etag, lastModified: res.lastModified }) : null;
  let title = "";
  let text = "";
  let links = [];

  if (kind === "html") {
    const isStart = ctx.startUrls.has(item.url);
    const parsed = parseHtml(decode(res.body), item.url, scope, { keepFooter: isStart });
    links = discoveredItems(parsed);
    title = parsed.title;
    text = isStart ? parsed.text : removeLines(parsed.text, ctx.boilerplate);
  } else {
    if (existing && existing.source_hash === sourceHash) {
      await store.markSeen(existing.id, runId, { validator });
      return { status: "unchanged", note: "same bytes" };
    }
    if (kind === "pdf") {
      const pdf = await extractPdf(res.body, { ocr: (png, mime) => ocrImage(ctx.env, png, mime) });
      title = item.hint || pdf.title || fileNameTitle(item.url);
      text = pdf.text;
    } else if (kind === "image") {
      if (res.body.byteLength < LIMITS.minImageBytes) return { status: "skipped", note: "image too small to hold a notice" };
      ctx.ocrImages++;
      const mime = (res.contentType.split(";")[0] || "image/jpeg").trim();
      text = normalizeText(await ocrImage(ctx.env, res.body, mime));
      title = item.hint || fileNameTitle(item.url);
    } else {
      return { status: "skipped", note: `unsupported type ${res.contentType}` };
    }
  }

  const studentData = studentDataReason(text);
  if (studentData) return { status: "student-data", note: studentData, links };
  if (text.replace(/\s+/g, "").length < 30) return { status: "empty", links };

  const contentHash = await sha256Hex(`${title}\n${text}`);
  if (existing && existing.content_hash === contentHash) {
    await store.markSeen(existing.id, runId, { sourceHash, validator });
    return { status: "unchanged", links };
  }
  const duplicateOf = await store.seenDuplicate(contentHash, runId, item.url);
  if (duplicateOf) return { status: "duplicate", note: duplicateOf, links };

  const chunks = chunkText(text, { maxTokens: LIMITS.chunkTokens, overlapTokens: LIMITS.chunkOverlapTokens });
  const vectors = await embed(ctx.env, chunks.map((chunk) => embeddingInput(title, chunk)));
  const page = {
    id: existing?.id || (await store.pageIdFor(item.url)),
    url: item.url,
    title: title.slice(0, 500),
    type: kind,
    contentHash,
    sourceHash,
    validator,
    fetchedAt: new Date().toISOString(),
  };
  await store.savePage(page, chunks, vectors, { runId, oldChunkCount: Number(existing?.chunk_count || 0) });
  return { status: "saved", note: `${chunks.length} chunks`, links };
}

export async function finalizeRun(env, runId, collegeId, { failed = false, error = null } = {}) {
  const runs = runsFor(env, collegeId);
  const store = forCollege(env, collegeId);
  const counts = await runs.countItems(runId);
  let deleted = 0;
  let deletionSkipped = null;
  if (failed) {
    deletionSkipped = "run failed";
  } else if (counts["skipped-limit"]) {
    deletionSkipped = "page limit reached, so missing pages may still exist on the site";
  } else if (!(counts.saved || counts.unchanged)) {
    deletionSkipped = "no page could be fetched in this run";
  } else {
    const unseen = await store.listUnseen(runId);
    const total = await store.countPages();
    if (unseen.length > 2 && unseen.length > total * LIMITS.maxDeleteRatio) {
      deletionSkipped = `${unseen.length} of ${total} pages missing; site may be down, nothing deleted`;
    } else {
      for (const page of unseen) {
        await store.deletePage(page);
        deleted++;
      }
    }
  }
  const stats = { counts, deleted, deletionSkipped, notes: await runs.notes(runId), index: await store.stats() };
  await runs.updateRun(runId, { status: failed ? "failed" : "complete", stats, error, finished: true });
  await runs.clearQueue(runId);
  return stats;
}

/** Re-embed every stored chunk of a college (e.g. after creating the metadata index). */
export async function reindexStep(env, collegeId, afterId) {
  const store = forCollege(env, collegeId);
  const rows = await store.listChunks(afterId, 100);
  if (rows.length) {
    const vectors = await embed(env, rows.map((r) => embeddingInput(r.title, r.text)));
    await store.upsertChunkVectors(rows, vectors);
  }
  return { afterId: rows.length ? rows[rows.length - 1].id : afterId, count: rows.length, done: rows.length < 100 };
}
