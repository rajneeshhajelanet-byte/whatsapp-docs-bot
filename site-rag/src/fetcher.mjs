import robotsParser from "robots-parser";
import { CRAWLER_USER_AGENT, LIMITS } from "./config.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ROBOTS_UNAVAILABLE = "# robots.txt unavailable (server error)\nUser-agent: *\nDisallow: /\n";
const bareHost = (host) => host.toLowerCase().replace(/^www\./, "");

/**
 * Fetches pages for one institute's crawl: obeys robots.txt, waits between requests, follows
 * redirects only inside the site, and caps response sizes. `robotsTexts` (origin -> robots.txt body)
 * is carried between Workflow steps so robots.txt is fetched once per run.
 */
export class SiteFetcher {
  constructor(scope, { robotsTexts = {}, fetchImpl = globalThis.fetch, delayMs = LIMITS.minDelayMs } = {}) {
    this.scope = scope;
    this.robotsTexts = { ...robotsTexts };
    this.parsers = new Map();
    this.fetchImpl = fetchImpl;
    this.delayMs = delayMs;
    this.lastRequestAt = 0;
  }

  inScope(url) {
    try {
      const { protocol, hostname } = new URL(url);
      return (protocol === "https:" || protocol === "http:") && Boolean(this.scope.canonical[bareHost(hostname)]);
    } catch {
      return false;
    }
  }

  async #raw(url, headers, maxBytes) {
    const parser = this.parsers.get(new URL(url).origin);
    const crawlDelay = Number(parser?.getCrawlDelay(CRAWLER_USER_AGENT)) || 0;
    const wait = this.lastRequestAt + Math.max(this.delayMs, Math.min(crawlDelay, 60) * 1000) - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      const response = await this.fetchImpl(url, {
        redirect: "manual",
        headers: { "User-Agent": CRAWLER_USER_AGENT, Accept: "text/html,application/pdf,image/*;q=0.8,*/*;q=0.5", ...headers },
        signal: AbortSignal.timeout(LIMITS.fetchTimeoutMs),
      });
      const declared = Number(response.headers.get("content-length") || 0);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return { response, body: null };
      }
      if (declared > maxBytes) {
        await response.body?.cancel();
        return { response, body: null, tooLarge: true };
      }
      const body = await readCapped(response, maxBytes);
      return { response, body, tooLarge: body === null };
    } finally {
      this.lastRequestAt = Date.now();
    }
  }

  async robots(origin) {
    if (this.parsers.has(origin)) return this.parsers.get(origin);
    let text = this.robotsTexts[origin];
    if (text === undefined) {
      try {
        let robotsUrl = `${origin}/robots.txt`;
        let { response, body } = await this.#raw(robotsUrl, {}, 512 * 1024);
        for (let hop = 0; hop < LIMITS.maxRedirects && response.status >= 300 && response.status < 400; hop++) {
          const location = response.headers.get("location");
          if (!location) break;
          robotsUrl = new URL(location, robotsUrl).toString();
          ({ response, body } = await this.#raw(robotsUrl, {}, 512 * 1024));
        }
        if (response.status >= 200 && response.status < 300 && body) text = new TextDecoder().decode(body);
        else if (response.status >= 400 && response.status < 500) text = ""; // no robots.txt: all allowed
        else text = ROBOTS_UNAVAILABLE; // server error: stay out this run, but keep what is indexed
      } catch {
        text = ROBOTS_UNAVAILABLE;
      }
      this.robotsTexts[origin] = text;
    }
    const parser = robotsParser(`${origin}/robots.txt`, text);
    this.parsers.set(origin, parser);
    return parser;
  }

  async allowed(url) {
    const parser = await this.robots(new URL(url).origin);
    return parser.isAllowed(url, CRAWLER_USER_AGENT) !== false;
  }

  /** True when robots.txt could not be read this run (site down), as opposed to a real Disallow. */
  robotsUnavailable(url) {
    return this.robotsTexts[new URL(url).origin] === ROBOTS_UNAVAILABLE;
  }

  async sitemaps(origin) {
    const parser = await this.robots(origin);
    return parser.getSitemaps();
  }

  /**
   * GET a URL. Returns { status, url (final), contentType, etag, lastModified, body } or
   * { status, skipped: reason }.
   */
  async get(url, { maxBytes, headers = {} } = {}) {
    let current = url;
    for (let hop = 0; hop <= LIMITS.maxRedirects; hop++) {
      if (!this.inScope(current)) return { status: 0, url: current, skipped: "redirected off-site" };
      if (!(await this.allowed(current))) return { status: 0, url: current, skipped: "blocked by robots.txt" };
      const { response, body, tooLarge } = await this.#raw(current, hop === 0 ? headers : {}, maxBytes);
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        const location = response.headers.get("location");
        if (!location) return { status: response.status, url: current, skipped: "redirect without location" };
        current = new URL(location, current).toString();
        continue;
      }
      if (tooLarge) return { status: response.status, url: current, skipped: `larger than ${maxBytes} bytes` };
      return {
        status: response.status,
        url: current,
        contentType: response.headers.get("content-type") || "",
        etag: response.headers.get("etag") || "",
        lastModified: response.headers.get("last-modified") || "",
        body,
      };
    }
    return { status: 0, url: current, skipped: "too many redirects" };
  }
}

async function readCapped(response, maxBytes) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** <loc> URLs from a sitemap or sitemap index body. */
export function parseSitemap(xml) {
  const decode = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => decode(m[1]));
  return { isIndex: /<sitemapindex[\s>]/i.test(xml), locs };
}
