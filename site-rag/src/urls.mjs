import { DENY_PATH, SKIP_EXT } from "./config.mjs";

const TRACKING_PARAM = /^(utm_\w+|fbclid|gclid|msclkid|mc_cid|mc_eid|_ga|ref)$/i;

const bareHost = (host) => host.toLowerCase().replace(/^www\./, "");

/**
 * The hosts one institute's crawl may visit: each start URL's host, with and without "www.".
 * `canonical` maps either spelling to the one used in the start URL, so www and non-www pages
 * are stored once.
 */
export function siteScope(startUrls) {
  const canonical = new Map();
  for (const raw of startUrls) {
    const url = new URL(raw);
    canonical.set(bareHost(url.hostname), { host: url.hostname.toLowerCase(), protocol: url.protocol });
  }
  return { canonical: Object.fromEntries(canonical) };
}

/** Absolute, canonical form of a link, or null when it is off-site, not http(s) or unusable. */
export function normalizeUrl(input, base, scope) {
  let url;
  try {
    url = new URL(String(input).trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const site = scope.canonical[bareHost(url.hostname)];
  if (!site) return null;
  url.protocol = site.protocol;
  url.hostname = site.host;
  url.port = "";
  url.hash = "";
  url.username = "";
  url.password = "";
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/{2,}/g, "/").replace(/\/index\.(html?|php|aspx?)$/i, "/");
  return url.toString();
}

/** "html", "pdf", "image" or "skip", judged from the URL alone. */
export function kindFromUrl(url) {
  const path = new URL(url).pathname.toLowerCase();
  if (path.endsWith(".pdf")) return "pdf";
  if (/\.(jpe?g|png|webp)$/.test(path)) return "image";
  if (SKIP_EXT.test(path)) return "skip";
  return "html";
}

/** "html", "pdf", "image" or null, judged from a Content-Type header. */
export function kindFromContentType(contentType = "") {
  const type = contentType.toLowerCase();
  if (type.includes("text/html") || type.includes("application/xhtml")) return "html";
  if (type.includes("application/pdf")) return "pdf";
  if (/image\/(jpeg|png|webp)/.test(type)) return "image";
  return null;
}

/** True for URLs that look like logins or per-student records; these are never fetched. */
export function isDenied(url) {
  const { pathname, search } = new URL(url);
  let path = pathname + search;
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the encoded form
  }
  return DENY_PATH.test(path.replace(/\s+/g, "-"));
}

export function fileNameTitle(url) {
  const last = new URL(url).pathname.split("/").filter(Boolean).pop() || url;
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // keep as is
  }
  return name.replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ").trim() || url;
}
