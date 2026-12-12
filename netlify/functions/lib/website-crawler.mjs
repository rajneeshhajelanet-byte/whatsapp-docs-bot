import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { load } from "cheerio";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { Agent } from "undici";
import mammoth from "mammoth";
import ExcelJS from "exceljs";
import {
  getInstituteRegistry,
  getKnowledgeSourceKey,
} from "./data.mjs";
import {
  listImportedDocuments,
  saveImportJob,
  saveImportedDocument,
} from "./website-import-store.mjs";

const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse");

export const MAX_WEBSITE_PAGES = 1000;
export const DEFAULT_MAX_WEBSITE_PAGES = 200;
export const MAX_SITE_RESOURCE_BYTES = 12 * 1024 * 1024;
export const MIN_REQUEST_DELAY_MS = 1000;
const USER_AGENT = "CollegeKnowledgeImporter/1.0 (+authorized college knowledge import; contact site admin)";
const MAX_DISCOVERED_SOURCES = MAX_WEBSITE_PAGES * 21;
const MAX_SITEMAPS_PER_IMPORT = 20;
const LOGIN_PATH = /(?:^|\/)(?:login|log-in|signin|sign-in|register|signup|password|account)(?:\/|\.|$)/i;
const SOCIAL_HOST = /(?:^|\.)((facebook|instagram|youtube|linkedin|twitter|x|wa)\.com|t\.me|pinterest\.com|threads\.net)$/i;
const CATEGORIES = [
  "admission", "fees", "courses", "faculty", "placement", "facilities",
  "contact", "notices", "exams", "other",
];

export function normalizeWebsiteUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Enter a valid website URL.");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP and HTTPS website URLs are supported.");
  }
  if (url.username || url.password) throw new Error("Website URLs must not contain credentials.");
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw new Error("Non-standard website ports are not allowed.");
  }
  if (isIP(url.hostname)) throw new Error("Use a website hostname, not an IP address.");
  url.hash = "";
  url.search = "";
  url.hostname = url.hostname.toLowerCase();
  if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

function baseDomain(hostname) {
  return hostname.replace(/^www\./, "");
}

export function isAllowedHost(hostname, rootHost) {
  const allowedRoot = baseDomain(rootHost.toLowerCase());
  const host = hostname.toLowerCase();
  return host === allowedRoot || host.endsWith(`.${allowedRoot}`);
}

function isPublicIpv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0)
  );
}

function isPublicAddress(address) {
  const version = isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version !== 6) return false;
  const normalized = address.toLowerCase();
  const firstHextet = Number.parseInt(normalized.split(":")[0] || "0", 16);
  return firstHextet >= 0x2000 && firstHextet <= 0x3fff &&
    !normalized.startsWith("2001:db8:");
}

export async function assertPublicHostname(hostname, resolveHost = lookup) {
  if (isIP(hostname)) throw new Error("IP address URLs are not allowed.");
  const addresses = await resolveHost(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address))) {
    throw new Error("Website hostname must resolve only to public IP addresses.");
  }
}

export function canCrawlUrl(url, rootHost, robotsRules = []) {
  if (!isAllowedHost(url.hostname, rootHost)) return false;
  if (LOGIN_PATH.test(url.pathname) || SOCIAL_HOST.test(url.hostname)) return false;
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|mp4|mov|avi|mp3|wav|zip|rar|7z)$/i.test(url.pathname)) {
    return false;
  }
  return !isRobotsDisallowed(url, robotsRules);
}

function patternMatches(path, rule) {
  const endAnchored = rule.path.endsWith("$");
  const pattern = endAnchored ? rule.path.slice(0, -1) : rule.path;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}${endAnchored ? "$" : ".*$"}`).test(path);
}

export function parseRobotsTxt(text, userAgent = "CollegeKnowledgeImporter") {
  const groups = [];
  let group = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0].trim();
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const directive = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (directive === "user-agent") {
      if (!group || group.hasRules) {
        group = { agents: [], rules: [], delayMs: 0, sitemaps: [], hasRules: false };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if (group && directive === "sitemap" && value) {
      group.sitemaps.push(value);
    } else if (group && directive === "crawl-delay" && Number.isFinite(Number(value))) {
      group.delayMs = Math.max(group.delayMs, Number(value) * 1000);
    } else if (group && ["allow", "disallow"].includes(directive)) {
      group.hasRules = true;
      if (value) group.rules.push({ type: directive, path: value });
    }
  }
  const agent = userAgent.toLowerCase();
  const matching = groups.filter((item) => item.agents.includes(agent));
  const selected = matching.length
    ? matching
    : groups.filter((item) => item.agents.includes("*"));
  return {
    rules: selected.flatMap((item) => item.rules),
    delayMs: Math.max(MIN_REQUEST_DELAY_MS, ...selected.map((item) => item.delayMs)),
    sitemaps: [...new Set(groups.flatMap((item) => item.sitemaps))],
  };
}

function isRobotsDisallowed(url, rules) {
  let best = null;
  const path = `${url.pathname}${url.search}`;
  for (const rule of rules) {
    if (!patternMatches(path, rule)) continue;
    const specificity = rule.path.replace(/[*$]/g, "").length;
    if (!best || specificity > best.specificity ||
      (specificity === best.specificity && rule.type === "allow")) {
      best = { specificity, type: rule.type };
    }
  }
  return best?.type === "disallow";
}

function normalizeUrl(rawUrl) {
  const url = new URL(rawUrl);
  url.hash = "";
  url.search = "";
  url.hostname = url.hostname.toLowerCase();
  if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

function recordDiscoveredSource(job, rawUrl) {
  const sources = job.discoveredSources ||= [];
  if (!(job.discoveredSourceSet instanceof Set)) {
    Object.defineProperty(job, "discoveredSourceSet", {
      value: new Set(sources),
      writable: true,
      configurable: true,
    });
  }
  if (sources.length < MAX_DISCOVERED_SOURCES && !job.discoveredSourceSet.has(rawUrl)) {
    sources.push(rawUrl);
    job.discoveredSourceSet.add(rawUrl);
  }
}

function looksLikeLoginPage(url, title, text) {
  return LOGIN_PATH.test(url.pathname) ||
    /\b(sign in|log in|login to continue|password required)\b/i.test(`${title}\n${text.slice(0, 1000)}`);
}

function extractHtml(html, pageUrl) {
  const $ = load(html);
  const title = $("title").first().text().trim() ||
    $("h1").first().text().trim() ||
    new URL(pageUrl).pathname.split("/").filter(Boolean).pop() ||
    new URL(pageUrl).hostname;
  const main = $("main, article, [role='main'], #main-content, #content, .main-content, .content-area")
    .filter((_, element) => $(element).text().trim().length > 100)
    .first();
  const content = main.length ? main : $("body");
  content.find([
    "script", "style", "noscript", "nav", "header", "footer", "aside", "form",
    "iframe", "svg", "button", "input", "select", "textarea",
    "[aria-hidden='true']", "[role='navigation']", "[role='banner']",
    "[class*='cookie' i]", "[id*='cookie' i]", "[class*='menu' i]",
    "[class*='navbar' i]", "[class*='social' i]",
  ].join(",")).remove();
  content.find("a[href]").each((_, anchor) => {
    const href = $(anchor).attr("href");
    if (!href) return;
    try {
      $(anchor).attr("href", new URL(href, pageUrl).href);
    } catch {
      $(anchor).removeAttr("href");
    }
  });
  const turndown = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
  });
  turndown.use(gfm);
  return {
    title,
    html: content.html() || "",
    markdown: turndown.turndown(content.html() || "").trim(),
  };
}

export function categorizeContent(title, url, markdown) {
  const text = `${title} ${url} ${markdown.slice(0, 5000)}`.toLowerCase();
  const rules = [
    ["fees", /\b(fee|fees|tuition|payment|refund|scholarship|फीस|शुल्क)\b/],
    ["admission", /\b(admission|admissions|apply|application|eligibility|enrol|enroll|प्रवेश)\b/],
    ["courses", /\b(course|courses|program|programme|curriculum|syllabus|b\.?tech|engineering|department)\b/],
    ["faculty", /\b(faculty|professor|lecturer|staff|teacher)\b/],
    ["placement", /\b(placement|recruit|employer|career|internship)\b/],
    ["facilities", /\b(facility|facilities|infrastructure|laboratory|library|hostel|campus|lab)\b/],
    ["contact", /\b(contact|phone|email|address|location|reach us)\b/],
    ["notices", /\b(notice|circular|announcement|notification)\b/],
    ["exams", /\b(exam|examination|result|timetable|assessment)\b/],
  ];
  return rules.find(([, pattern]) => pattern.test(text))?.[0] || "other";
}

export function detectPossiblyPersonalData(text) {
  const hasStudentContext = /\b(student|students|roll\s*(?:no|number)|enrol(?:l)?ment|marks|result\s+of|merit\s+list)\b/i.test(text);
  const hasPersonalRecord = /\b(?:roll\s*(?:no|number)|marks?\s*[:=-]?\s*\d{1,3}|student\s+name|date\s+of\s+birth|dob)\b/i.test(text);
  const phoneMatches = text.match(/(?:\+?91[\s-]?)?[6-9]\d{9}\b/g) || [];
  const hasDensePhoneList = phoneMatches.length >= 5;
  return hasPersonalRecord || (hasStudentContext && phoneMatches.length > 0) || hasDensePhoneList;
}

export function isOutdatedContent(text, currentYear = new Date().getFullYear()) {
  const years = [...text.matchAll(/\b(?:19|20)\d{2}\b/g)].map((match) => Number(match[0]));
  return years.some((year) => year < currentYear - 2);
}

function normalizedContent(content) {
  return content.toLowerCase().replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
}

function hashContent(content) {
  return createHash("sha256").update(normalizedContent(content)).digest("hex");
}

function shingles(content) {
  const words = normalizedContent(content).split(/\W+/u).filter(Boolean);
  const set = new Set();
  for (let index = 0; index < words.length - 4; index += 1) {
    set.add(words.slice(index, index + 5).join(" "));
  }
  return set;
}

function isNearDuplicate(content, candidates) {
  if (content.length < 200) return false;
  const source = shingles(content);
  if (!source.size) return false;
  for (const candidate of candidates) {
    const other = shingles(candidate);
    if (!other.size) continue;
    let intersection = 0;
    for (const item of source) if (other.has(item)) intersection += 1;
    const union = source.size + other.size - intersection;
    if (union && intersection / union >= 0.92) return true;
  }
  return false;
}

function fileKind(url, contentType) {
  const pathname = url.pathname.toLowerCase();
  if (pathname.endsWith(".pdf") || contentType.includes("application/pdf")) return "pdf";
  if (pathname.endsWith(".docx") || contentType.includes("wordprocessingml")) return "docx";
  if (pathname.endsWith(".xlsx") || contentType.includes("spreadsheetml")) return "xlsx";
  if (pathname.endsWith(".html") || pathname.endsWith(".htm") || contentType.includes("text/html")) return "html";
  return "unknown";
}

function markdownTable(rows) {
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const values = rows.map((row) => Array.from({ length: width }, (_, index) =>
    String(row[index] ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim()));
  return [
    `| ${values[0].join(" | ")} |`,
    `| ${values[0].map(() => "---").join(" | ")} |`,
    ...values.slice(1).map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

export async function convertDocument(buffer, kind) {
  if (kind === "pdf") {
    const result = await pdfParse(buffer);
    const text = String(result.text || "").trim();
    return { markdown: text, needsManualReview: !text };
  }
  if (kind === "docx") {
    const result = await mammoth.convertToMarkdown({ buffer });
    return { markdown: result.value.trim(), needsManualReview: false };
  }
  if (kind === "xlsx") {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const sheets = [];
    workbook.eachSheet((worksheet) => {
      const rows = [];
      worksheet.eachRow({ includeEmpty: false }, (row) => {
        rows.push(row.values.slice(1).map((cell) => {
          if (cell && typeof cell === "object" && "text" in cell) return cell.text;
          if (cell && typeof cell === "object" && "result" in cell) return cell.result;
          return cell ?? "";
        }));
      });
      if (rows.length) sheets.push(`## ${worksheet.name}\n\n${markdownTable(rows)}`);
    });
    return { markdown: sheets.join("\n\n").trim(), needsManualReview: false };
  }
  throw new Error("This file type is not supported by the website importer.");
}

function isAttachmentUrl(url) {
  return /\.(?:pdf|docx|xlsx)$/i.test(url.pathname);
}

function safeFilename(title, extension = "md") {
  const base = title.normalize("NFKD")
    .replace(/[^A-Za-z0-9._ -]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80) || "website-page";
  return `${base}.${extension}`;
}

function robotsCanFetch(url, robots) {
  return !isRobotsDisallowed(url, robots.rules);
}

function normalizeQueueUrl(rawUrl) {
  try {
    return normalizeUrl(rawUrl).href;
  } catch {
    return null;
  }
}

async function fetchBounded(rawUrl, {
  rootHost,
  job,
  fetchImpl,
  resolveHost,
  sleep,
  delayMs = MIN_REQUEST_DELAY_MS,
  maxBytes,
  timeoutMs = 20_000,
  redirectLimit = 5,
}) {
  let current = normalizeUrl(rawUrl);
  const dispatcher = fetchImpl === globalThis.fetch
    ? new Agent({
      connect: {
        lookup(hostname, options, callback) {
          resolveHost(hostname, { all: true, verbatim: true }).then((addresses) => {
            if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address))) {
              callback(new Error("Website hostname must resolve only to public IP addresses."));
              return;
            }
            if (options?.all) callback(null, addresses);
            else callback(null, addresses[0].address, addresses[0].family);
          }, callback);
        },
      },
    })
    : null;
  try {
    for (let attempt = 0; attempt <= redirectLimit; attempt += 1) {
      if (!isAllowedHost(current.hostname, rootHost)) throw new Error("External redirect skipped.");
      await assertPublicHostname(current.hostname, resolveHost);
      if (job && sleep) await waitForPoliteDelay(job, delayMs, sleep);
      const requestOptions = {
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/pdf,application/vnd.openxmlformats-officedocument,application/msword,application/vnd.ms-excel,*/*;q=0.5" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (dispatcher) requestOptions.dispatcher = dispatcher;
      const response = await fetchImpl(current.href, requestOptions);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) throw new Error("Redirect response omitted its location.");
        current = normalizeUrl(new URL(location, current).href);
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const contentLength = Number(response.headers.get("content-length") || 0);
      if (contentLength > maxBytes) throw new Error("Resource exceeds the 12 MB import size limit.");
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > maxBytes) throw new Error("Resource exceeds the 12 MB import size limit.");
      return {
        url: current,
        buffer,
        contentType: (response.headers.get("content-type") || "").toLowerCase(),
      };
    }
    throw new Error("Too many redirects.");
  } finally {
    if (dispatcher) await dispatcher.close();
  }
}

function loadStoredRobots(job) {
  return job.robots || {};
}

async function getRobots(origin, job, dependencies) {
  const cached = loadStoredRobots(job);
  if (cached[origin]) return cached[origin];
  const robotsUrl = `${origin}/robots.txt`;
  try {
    const response = await fetchBounded(robotsUrl, {
      rootHost: job.rootHost,
      job,
      fetchImpl: dependencies.fetchImpl,
      resolveHost: dependencies.resolveHost,
      sleep: dependencies.sleep,
      timeoutMs: dependencies.timeoutMs,
      maxBytes: 512 * 1024,
    });
    const parsed = parseRobotsTxt(response.buffer.toString("utf8"));
    cached[origin] = parsed;
  } catch (error) {
    if (error.message.startsWith("External redirect")) {
      cached[origin] = { rules: [{ type: "disallow", path: "/" }], delayMs: MIN_REQUEST_DELAY_MS, sitemaps: [] };
    } else if (error.message.startsWith("HTTP 404")) {
      cached[origin] = { rules: [], delayMs: MIN_REQUEST_DELAY_MS, sitemaps: [] };
    } else {
      throw error;
    }
  }
  job.robots = cached;
  if (job.id) await saveImportJob(job);
  return cached[origin];
}

function extractSitemapUrls(xml) {
  return [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)]
    .map((match) => match[1].trim())
    .filter(Boolean);
}

async function seedFromSitemaps(job, dependencies) {
  if (job.sitemapsSeeded) return;
  job.sitemapsSeeded = true;
  const seed = normalizeUrl(job.sourceUrl);
  const robots = await getRobots(seed.origin, job, dependencies);
  const sitemapUrls = [
    ...robots.sitemaps,
    `${seed.origin}/sitemap.xml`,
  ];
  const sitemapSeen = new Set();
  const pageUrls = [];
  const queuedPages = new Set(job.queue);

  for (const sitemapUrl of sitemapUrls.slice(0, MAX_SITEMAPS_PER_IMPORT)) {
    const normalized = normalizeQueueUrl(sitemapUrl);
    if (!normalized || sitemapSeen.has(normalized)) continue;
    sitemapSeen.add(normalized);
    const sitemap = normalizeUrl(normalized);
    if (!isAllowedHost(sitemap.hostname, job.rootHost)) continue;
    try {
      const sitemapRobots = await getRobots(sitemap.origin, job, dependencies);
      if (!robotsCanFetch(sitemap, sitemapRobots)) continue;
      const result = await fetchBounded(sitemap.href, {
        rootHost: job.rootHost,
        job,
        fetchImpl: dependencies.fetchImpl,
        resolveHost: dependencies.resolveHost,
        sleep: dependencies.sleep,
        delayMs: sitemapRobots.delayMs,
        maxBytes: 2 * 1024 * 1024,
      });
      for (const item of extractSitemapUrls(result.buffer.toString("utf8"))) {
        if (job.pageLimitReached) break;
        const page = normalizeQueueUrl(new URL(item, result.url).href);
        if (!page || sitemapSeen.has(page)) continue;
        const pageUrl = normalizeUrl(page);
        if (isAllowedHost(pageUrl.hostname, job.rootHost)) {
          if (/\.xml(?:$|\?)/i.test(pageUrl.pathname)) sitemapUrls.push(page);
          else if (!queuedPages.has(page)) {
            if (job.queue.length + pageUrls.length < job.maxPages) {
              pageUrls.push(page);
              queuedPages.add(page);
            } else {
              job.pageLimitReached = true;
            }
          }
          sitemapSeen.add(page);
        }
      }
    } catch (error) {
      job.errors.push({ url: sitemap.href, message: error.message });
    }
  }

  const queueSet = new Set(job.queue);
  for (const page of pageUrls) {
    const pageUrl = normalizeUrl(page);
    const pageRobots = await getRobots(pageUrl.origin, job, dependencies);
    if (canCrawlUrl(pageUrl, job.rootHost, pageRobots.rules) && !queueSet.has(page)) {
      queueSet.add(page);
      job.queue.push(page);
    }
  }
  const source = seed.href;
  if (!queueSet.has(source)) job.queue.unshift(source);
  for (const page of pageUrls) recordDiscoveredSource(job, page);
  job.pagesFound = Math.min(job.maxPages, job.queue.length);
  await saveImportJob(job);
}

async function waitForPoliteDelay(job, delayMs, sleep) {
  const wait = Math.max(0, delayMs - (Date.now() - (job.lastRequestAt || 0)));
  if (wait) await sleep(wait);
  job.lastRequestAt = Date.now();
}

function titleFromFilename(url) {
  return decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || url.hostname)
    .replace(/\.(?:pdf|docx|xlsx|xls|doc)$/i, "")
    .replace(/[-_]+/g, " ");
}

function documentRecord(job, {
  sourceUrl,
  title,
  markdown,
  original,
  originalFilename,
  originalMimeType,
  needsManualReview = false,
  personalDataSkipped = false,
}) {
  const hash = markdown ? hashContent(markdown) : "";
  return {
    id: randomUUID(),
    collegeCode: job.collegeCode,
    knowledgeSource: job.knowledgeSource,
    title,
    filename: safeFilename(title, "md"),
    markdown,
    sourceUrl,
    lastFetchedAt: new Date().toISOString(),
    contentHash: hash,
    category: categorizeContent(title, sourceUrl, markdown || ""),
    status: "pending_review",
    needsManualReview,
    personalDataSkipped,
    outdated: markdown ? isOutdatedContent(`${title}\n${markdown}`) : false,
    originalFilename: originalFilename || "",
    originalMimeType: originalMimeType || "",
    originalBytes: original?.byteLength || 0,
    uploadedAt: Date.now(),
    uploadedBy: "website-import",
    importJobId: job.id,
  };
}

async function importAttachment(job, url, dependencies, robots) {
  if (!job.includeFiles) return false;
  if (!robotsCanFetch(url, robots)) return false;
  const fetched = await fetchBounded(url.href, {
    rootHost: job.rootHost,
    job,
    fetchImpl: dependencies.fetchImpl,
    resolveHost: dependencies.resolveHost,
    sleep: dependencies.sleep,
    delayMs: robots.delayMs,
    maxBytes: MAX_SITE_RESOURCE_BYTES,
  });
  recordDiscoveredSource(job, fetched.url.href);
  const kind = fileKind(fetched.url, fetched.contentType);
  if (!["pdf", "docx", "xlsx"].includes(kind)) return false;
  const conversion = await convertDocument(fetched.buffer, kind);
  const markdown = conversion.markdown;
  if (markdown && detectPossiblyPersonalData(markdown)) {
    const record = documentRecord(job, {
      sourceUrl: fetched.url.origin,
      title: "File flagged: possible personal information",
      markdown: "",
      needsManualReview: true,
      personalDataSkipped: true,
    });
    record.error = "Possible personal data detected. Content was not stored or indexed; inspect the original before importing manually.";
    await saveImportedDocument(record, null);
    job.errors.push({ url: fetched.url.href, message: "Possible personal data; held for manual review without indexing." });
  } else {
    const record = documentRecord(job, {
      sourceUrl: fetched.url.href,
      title: titleFromFilename(fetched.url),
      markdown,
      original: fetched.buffer,
      originalFilename: path.basename(fetched.url.pathname),
      originalMimeType: fetched.contentType,
      needsManualReview: conversion.needsManualReview,
    });
    if (markdown) await saveChangedDocument(job, record, fetched.buffer);
    else {
      record.error = "No selectable text could be extracted. Review the original file manually.";
      await saveImportedDocument(record, fetched.buffer);
    }
  }
  job.filesConverted += markdown ? 1 : 0;
  return true;
}

async function saveChangedDocument(job, record, original, knownDocuments) {
  const existing = knownDocuments || await listImportedDocuments(job.collegeCode);
  const sameSourceVersions = existing.filter((document) => document.sourceUrl === record.sourceUrl);
  const latest = sameSourceVersions.sort((a, b) => b.uploadedAt - a.uploadedAt)[0];
  if (latest?.contentHash === record.contentHash) {
    job.unchanged += 1;
    return false;
  }
  const contentCandidates = [
    ...existing.map((document) => document.markdown).filter(Boolean),
    ...job.contentCandidates,
  ];
  if (isNearDuplicate(record.markdown, contentCandidates)) {
    job.duplicates += 1;
    return false;
  }
  if (latest) record.supersedes = latest.id;
  await saveImportedDocument(record, original);
  job.contentCandidates.push(record.markdown);
  job.seenHashes[record.sourceUrl] = record.contentHash;
  return true;
}

function findAttachmentsAndPages(html, pageUrl, rootHost) {
  const $ = load(html);
  const pages = [];
  const attachments = [];
  $("a[href]").each((_, anchor) => {
    const href = $(anchor).attr("href");
    if (!href) return;
    let url;
    try {
      url = normalizeUrl(new URL(href, pageUrl).href);
    } catch {
      return;
    }
    if (!isAllowedHost(url.hostname, rootHost)) return;
    if (isAttachmentUrl(url)) attachments.push(url);
    else if (!/\.(?:png|jpe?g|gif|webp|svg|ico|mp4|mov|avi|mp3|wav|zip|rar|7z)$/i.test(url.pathname)) {
      pages.push(url.href);
    }
  });
  return { pages: [...new Set(pages)], attachments: [...new Map(attachments.map((url) => [url.href, url])).values()] };
}

function probablePersonalPage(title, markdown) {
  const excerpt = `${title}\n${markdown}`;
  return detectPossiblyPersonalData(excerpt);
}

async function markRemovedPages(job, visitedUrls, existingDocuments) {
  if (!job.resync) return;
  const visited = new Set([...visitedUrls, ...(job.discoveredSources || [])]);
  for (const document of existingDocuments) {
    if (document.importJobId === job.id || document.status !== "approved") continue;
    const sources = document.sourceUrls?.length ? document.sourceUrls : [document.sourceUrl];
    if (!sources.length) continue;
    const removedSources = sources.filter((source) => {
      try {
        const url = normalizeUrl(source);
        return isAllowedHost(url.hostname, job.rootHost) && !visited.has(url.href);
      } catch {
        return false;
      }
    });
    if (removedSources.length) {
      document.removedFromSourceAt = new Date().toISOString();
      document.removedSourceUrls = removedSources;
      await saveImportedDocument(document, null);
    } else if (document.removedFromSourceAt) {
      delete document.removedFromSourceAt;
      delete document.removedSourceUrls;
      await saveImportedDocument(document, null);
    }
  }
}

async function saveSmallPageSummaries(job, existingDocuments) {
  for (const [category, pages] of Object.entries(job.smallPages || {})) {
    if (pages.length < 2) {
      const page = pages[0];
      if (!page || page.markdown.length < 100) continue;
      const record = documentRecord(job, page);
      await saveChangedDocument(job, record, null, existingDocuments);
      continue;
    }
    const markdown = pages
      .map((page) => `### ${page.title}\nSource: ${page.sourceUrl}\n\n${page.markdown}`)
      .join("\n\n---\n\n");
    const record = documentRecord(job, {
      sourceUrl: pages[0].sourceUrl,
      title: `Website summary - ${category}`,
      markdown,
    });
    record.sourceUrls = pages.map((page) => page.sourceUrl);
    await saveChangedDocument(job, record, null, existingDocuments);
  }
  job.smallPages = {};
}

export async function crawlWebsiteBatch(jobId, {
  fetchImpl = globalThis.fetch,
  resolveHost = lookup,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  batchSize = 12,
} = {}) {
  const { getImportJob } = await import("./website-import-store.mjs");
  const job = await getImportJob(jobId);
  if (!job) throw new Error("Website import job not found.");
  if (job.status === "completed") return job;
  if (job.status === "running" && Date.now() - job.updatedAt < 15 * 60 * 1000) return job;

  job.status = "running";
  job.updatedAt = Date.now();
  job.errors ||= [];
  job.queue ||= [];
  job.visited ||= [];
  job.discoveredSources ||= [];
  job.robots ||= {};
  job.contentCandidates ||= [];
  job.seenHashes ||= {};
  job.pagesRead ||= 0;
  job.filesConverted ||= 0;
  job.duplicates ||= 0;
  job.unchanged ||= 0;
  const dependencies = { fetchImpl, resolveHost, sleep };
  const existingDocuments = await listImportedDocuments(job.collegeCode);
  if (!job.sitemapsSeeded) await seedFromSitemaps(job, dependencies);
  const visited = new Set(job.visited);
  const processed = new Set();
  const candidates = [
    ...job.contentCandidates,
  ];
  job.contentCandidates = [...new Set(candidates)];

  while (job.queue.length && processed.size < batchSize && job.pagesRead < job.maxPages) {
    const pageUrlText = job.queue.shift();
    if (!pageUrlText || visited.has(pageUrlText)) continue;
    const pageUrl = normalizeUrl(pageUrlText);
    if (!isAllowedHost(pageUrl.hostname, job.rootHost)) continue;
    const robots = await getRobots(pageUrl.origin, job, dependencies);
    if (!canCrawlUrl(pageUrl, job.rootHost, robots.rules)) {
      visited.add(pageUrl.href);
      job.visited.push(pageUrl.href);
      job.skipped += 1;
      processed.add(pageUrl.href);
      continue;
    }

    let fetched;
    try {
      fetched = await fetchBounded(pageUrl.href, {
        rootHost: job.rootHost,
        job,
        fetchImpl,
        resolveHost,
        sleep,
        delayMs: robots.delayMs,
        maxBytes: MAX_SITE_RESOURCE_BYTES,
      });
    } catch (error) {
      job.errors.push({ url: pageUrl.href, message: error.message });
      visited.add(pageUrl.href);
      job.visited.push(pageUrl.href);
      job.pagesRead += 1;
      processed.add(pageUrl.href);
      await saveImportJob(job);
      continue;
    }

    const kind = fileKind(fetched.url, fetched.contentType);
    if (["pdf", "docx", "xlsx"].includes(kind)) {
      try {
        if (job.includeFiles) await importAttachment(job, fetched.url, dependencies, robots);
      } catch (error) {
        job.errors.push({ url: fetched.url.href, message: error.message });
      }
    } else if (kind === "html") {
      const html = fetched.buffer.toString("utf8");
      if (!/<form(?:\s|>)/i.test(html)) {
        const extracted = extractHtml(html, fetched.url.href);
        if (!looksLikeLoginPage(fetched.url, extracted.title, extracted.markdown)) {
          const links = findAttachmentsAndPages(extracted.html, fetched.url, job.rootHost);
          recordDiscoveredSource(job, fetched.url.href);
          for (const linkedUrl of links.pages) {
            recordDiscoveredSource(job, linkedUrl);
            if (visited.has(linkedUrl) || job.queue.includes(linkedUrl)) continue;
            if (job.queue.length + visited.size < job.maxPages) {
              const candidate = normalizeUrl(linkedUrl);
              const candidateRobots = await getRobots(candidate.origin, job, dependencies);
              if (canCrawlUrl(candidate, job.rootHost, candidateRobots.rules)) {
                job.queue.push(linkedUrl);
                job.pagesFound += 1;
              } else {
                job.skipped += 1;
              }
            } else {
              job.pageLimitReached = true;
            }
          }

          if (probablePersonalPage(extracted.title, extracted.markdown)) {
            const record = documentRecord(job, {
              sourceUrl: fetched.url.origin,
              title: "Page flagged: possible personal information",
              markdown: "",
              needsManualReview: true,
              personalDataSkipped: true,
            });
            record.error = "Possible personal information detected. Page content was discarded and must not be published.";
            await saveImportedDocument(record, null);
            job.errors.push({ url: fetched.url.href, message: "Possible personal data; page content discarded." });
          } else if (extracted.markdown.length >= 100) {
            const record = documentRecord(job, {
              sourceUrl: fetched.url.href,
              title: extracted.title,
              markdown: extracted.markdown,
            });
            await saveChangedDocument(job, record, null, existingDocuments);
          } else if (extracted.markdown) {
            job.smallPages ||= {};
            const category = categorizeContent(extracted.title, fetched.url.href, extracted.markdown);
            job.smallPages[category] ||= [];
            job.smallPages[category].push({ sourceUrl: fetched.url.href, title: extracted.title, markdown: extracted.markdown });
          }

          if (job.includeFiles) {
            for (const attachment of links.attachments.slice(0, 20)) {
              recordDiscoveredSource(job, attachment.href);
              try {
                await importAttachment(job, attachment, dependencies, await getRobots(attachment.origin, job, dependencies));
              } catch (error) {
                job.errors.push({ url: attachment.href, message: error.message });
              }
            }
          }
        } else {
          job.skipped += 1;
        }
      } else {
        job.skipped += 1;
      }
    } else {
      job.skipped += 1;
    }

    visited.add(fetched.url.href);
    job.visited.push(fetched.url.href);
    recordDiscoveredSource(job, fetched.url.href);
    job.pagesRead += 1;
    processed.add(fetched.url.href);
    job.pagesFound = Math.min(job.maxPages, Math.max(job.pagesFound, job.queue.length + job.visited.length));
    job.updatedAt = Date.now();
    await saveImportJob(job);
  }

  job.updatedAt = Date.now();
  if (job.queue.length && job.pagesRead < job.maxPages) {
    job.status = "queued";
  } else if (job.queue.length) {
    job.status = "completed";
    job.pageLimitReached = true;
  } else {
    job.status = "completed";
    await saveSmallPageSummaries(job, existingDocuments);
    if (!job.pageLimitReached) {
      await markRemovedPages(job, job.visited, existingDocuments);
    }
  }
  await saveImportJob(job);
  return job;
}

const LIVE_MAX_SOURCES = 3;
const LIVE_MAX_RESOURCE_BYTES = 2 * 1024 * 1024;
const LIVE_MAX_TOTAL_BYTES = 6 * 1024 * 1024;
const LIVE_MAX_MEDIA = 2;
const LIVE_REQUEST_BUDGET_MS = 18_000;
const LIVE_REQUEST_TIMEOUT_MS = 5_000;
const LIVE_QUESTION_STOP_WORDS = new Set([
  "about", "after", "are", "can", "could", "does", "for", "from", "have", "how",
  "is", "it", "me", "of", "on", "please", "tell", "that", "the", "their", "there",
  "this", "to", "what", "when", "where", "which", "who", "with", "would",
]);

function liveQuestionTerms(question) {
  return [...new Set(question.toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 2 && !LIVE_QUESTION_STOP_WORDS.has(term)))];
}

function liveResourceKind(url) {
  const kind = fileKind(url, "");
  if (kind !== "unknown") return kind;
  const extension = url.pathname.toLowerCase().match(/\.(jpe?g|png|webp)$/)?.[1];
  if (extension) return "image";
  return "html";
}

function canReadLiveUrl(url, rootHost, robotsRules = []) {
  const kind = liveResourceKind(url);
  if (kind !== "image") return canCrawlUrl(url, rootHost, robotsRules);
  return isAllowedHost(url.hostname, rootHost) &&
    !LOGIN_PATH.test(url.pathname) &&
    !SOCIAL_HOST.test(url.hostname) &&
    !isRobotsDisallowed(url, robotsRules);
}

function findLiveCandidates(html, pageUrl, rootHost, terms) {
  const $ = load(html);
  const candidates = new Map();
  const add = (rawUrl, label, elementKind) => {
    let url;
    try {
      url = normalizeUrl(new URL(rawUrl, pageUrl).href);
    } catch {
      return;
    }
    const kind = elementKind || liveResourceKind(url);
    if (!["html", "pdf", "docx", "xlsx", "image"].includes(kind)) return;
    if (!isAllowedHost(url.hostname, rootHost) ||
      (kind === "image" ? !canReadLiveUrl(url, rootHost) : !canCrawlUrl(url, rootHost))) return;
    const searchable = `${label} ${url.pathname}`.toLowerCase();
    const score = terms.reduce((total, term) => total + (searchable.includes(term) ? 1 : 0), 0);
    if (score === 0) return;
    const existing = candidates.get(url.href);
    if (!existing || score > existing.score) candidates.set(url.href, { url, kind, score });
  };
  $("a[href]").each((_, anchor) => {
    add($(anchor).attr("href"), `${$(anchor).text()} ${$(anchor).attr("title") || ""}`);
  });
  $("img[src]").each((_, image) => {
    add($(image).attr("src"), `${$(image).attr("alt") || ""} ${$(image).attr("title") || ""}`, "image");
  });
  return [...candidates.values()].sort((a, b) => b.score - a.score).slice(0, 8);
}

export async function readLiveWebsiteSources(urls, question, {
  fetchImpl = globalThis.fetch,
  resolveHost = lookup,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const documents = [];
  const media = [];
  const errors = [];
  const terms = liveQuestionTerms(question);
  const startedAt = Date.now();
  let totalBytes = 0;

  for (const rawUrl of [...new Set(urls)].slice(0, LIVE_MAX_SOURCES)) {
    let sourceUrl;
    let sourceHost;
    try {
      sourceUrl = normalizeWebsiteUrl(rawUrl);
      sourceHost = baseDomain(sourceUrl.hostname);
    } catch (error) {
      errors.push({ url: String(rawUrl), message: error.message });
      continue;
    }

    const job = { rootHost: sourceHost, lastRequestAt: 0, robots: {} };
    const dependencies = { fetchImpl, resolveHost, sleep };
    const visited = new Set();
    const queue = [{ url: sourceUrl, kind: liveResourceKind(sourceUrl), isRoot: true }];

    while (queue.length && visited.size < 2 && totalBytes < LIVE_MAX_TOTAL_BYTES) {
      if (Date.now() - startedAt >= LIVE_REQUEST_BUDGET_MS) {
        errors.push({ url: sourceUrl.href, message: "Live website request time budget exceeded." });
        break;
      }
      const candidate = queue.shift();
      if (visited.has(candidate.url.href)) continue;
      visited.add(candidate.url.href);
      try {
        const robots = await getRobots(candidate.url.origin, job, dependencies);
        if (!canReadLiveUrl(candidate.url, sourceHost, robots.rules)) continue;
        const fetched = await fetchBounded(candidate.url.href, {
          rootHost: sourceHost,
          job,
          fetchImpl,
          resolveHost,
          sleep,
          delayMs: robots.delayMs,
          timeoutMs: LIVE_REQUEST_TIMEOUT_MS,
          maxBytes: Math.min(LIVE_MAX_RESOURCE_BYTES, LIVE_MAX_TOTAL_BYTES - totalBytes),
        });
        totalBytes += fetched.buffer.byteLength;
        const kind = fileKind(fetched.url, fetched.contentType) === "unknown"
          ? candidate.kind
          : fileKind(fetched.url, fetched.contentType);

        if (kind === "html") {
          const html = fetched.buffer.toString("utf8");
          if (/<form(?:\s|>)/i.test(html)) continue;
          const extracted = extractHtml(html, fetched.url.href);
          if (looksLikeLoginPage(fetched.url, extracted.title, extracted.markdown) ||
            probablePersonalPage(extracted.title, extracted.markdown)) continue;
          if (extracted.markdown) {
            documents.push({
              name: extracted.title,
              sourceUrl: fetched.url.href,
              content: extracted.markdown,
            });
          }
          if (candidate.isRoot && terms.length) {
            const links = findLiveCandidates(extracted.html, fetched.url, sourceHost, terms);
            const next = links.find((item) => item.kind !== "image" || media.length < LIVE_MAX_MEDIA);
            if (next) queue.push(next);
          }
          continue;
        }

        if (kind === "image" && media.length < LIVE_MAX_MEDIA &&
          /^image\/(?:jpeg|png|webp)$/.test(fetched.contentType.split(";")[0])) {
          media.push({
            sourceUrl: fetched.url.href,
            mimeType: fetched.contentType.split(";")[0],
            data: fetched.buffer.toString("base64"),
          });
          continue;
        }

        if (["pdf", "docx", "xlsx"].includes(kind)) {
          const converted = await convertDocument(fetched.buffer, kind);
          if (converted.markdown && !converted.needsManualReview &&
            !probablePersonalPage(titleFromFilename(fetched.url), converted.markdown)) {
            documents.push({
              name: titleFromFilename(fetched.url),
              sourceUrl: fetched.url.href,
              content: converted.markdown,
            });
          } else if (kind === "pdf" && converted.needsManualReview && media.length < LIVE_MAX_MEDIA) {
            media.push({
              sourceUrl: fetched.url.href,
              mimeType: "application/pdf",
              data: fetched.buffer.toString("base64"),
            });
          }
        }
      } catch (error) {
        errors.push({ url: candidate.url.href, message: error.message });
      }
    }
  }

  return { documents, media, errors };
}

export async function createWebsiteImportJob({
  collegeCode,
  sourceUrl,
  maxPages = DEFAULT_MAX_WEBSITE_PAGES,
  includeFiles = true,
  requestedBy,
  resync = false,
  resolveHost = lookup,
}) {
  const registry = await getInstituteRegistry();
  const college = registry.colleges.find((item) => item.code === collegeCode);
  if (!college) throw new Error("College not found.");
  const url = normalizeWebsiteUrl(sourceUrl);
  const rootHost = baseDomain(url.hostname);
  await assertPublicHostname(url.hostname, resolveHost);
  getKnowledgeSourceKey(college.knowledgeSource);

  const boundedMaxPages = Number(maxPages);
  if (!Number.isInteger(boundedMaxPages) || boundedMaxPages < 1 || boundedMaxPages > MAX_WEBSITE_PAGES) {
    throw new Error(`Maximum pages must be between 1 and ${MAX_WEBSITE_PAGES}.`);
  }
  const job = {
    id: randomUUID(),
    collegeCode,
    collegeName: college.name,
    knowledgeSource: college.knowledgeSource,
    sourceUrl: url.href,
    rootHost,
    maxPages: boundedMaxPages,
    includeFiles: includeFiles !== false,
    requestedBy: requestedBy || "admin",
    resync: Boolean(resync),
    status: "queued",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    pagesFound: 1,
    pagesRead: 0,
    filesConverted: 0,
    duplicates: 0,
    unchanged: 0,
    skipped: 0,
    errors: [],
    queue: [url.href],
    visited: [],
    robots: {},
    seenHashes: {},
    contentCandidates: [],
  };
  await saveImportJob(job);
  return job;
}

export const websiteImportCategories = CATEGORIES;
