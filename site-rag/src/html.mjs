import * as cheerio from "cheerio";
import { IMAGE_HINT, IMAGE_JUNK } from "./config.mjs";
import { normalizeText } from "./text.mjs";
import { normalizeUrl } from "./urls.mjs";

const ALWAYS_REMOVE = [
  "script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed",
  "form", "button", "select", "input", "textarea", "dialog", "[hidden]", "[aria-hidden=true]",
].join(",");

// Menus, navigation bars, breadcrumbs, cookie bars, social widgets.
const MENU_SELECTORS = [
  "nav", "[role=navigation]", "[role=menubar]", "[role=menu]", "[role=search]",
  ".navbar", ".nav-menu", ".main-menu", ".menu", ".submenu", ".sub-menu", ".dropdown-menu", ".mega-menu",
  "[class*=mobile-menu]", "[class*=rd-navbar]", "[class*=breadcrumb]", "[id*=breadcrumb]",
  "[class*=cookie]", "[id*=cookie]", "[class*=social]", "[class*=share]", ".skip-link", ".back-to-top",
  "#menu", "#navbar", "#nav",
].join(",");

// Page-wide header/footer areas. The homepage keeps its footer: it usually holds address and phone numbers.
const HEADER_SELECTORS = ["[role=banner]", ".page-head", ".site-header", "#header", ".top-bar", ".topbar"].join(",");
const FOOTER_SELECTORS = ["[role=contentinfo]", ".page-footer", ".site-footer", "#footer", ".footer", ".copyright"].join(",");

const BLOCK_TAGS = [
  "address", "article", "aside", "blockquote", "dd", "div", "dl", "dt", "figcaption", "figure",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "ol", "p", "pre",
  "section", "table", "tr", "ul",
].join(",");

const inline = (text) => String(text || "").replace(/\s+/g, " ").trim();

/**
 * Parse one HTML page: its title, its readable text without menus/headers/footers, the links to
 * follow, and images that may carry text worth OCR (notices, fee tables).
 */
export function parseHtml(html, pageUrl, scope, { keepFooter = false } = {}) {
  const $ = cheerio.load(html);
  let base = pageUrl;
  const baseHref = $("base[href]").attr("href");
  if (baseHref) {
    try {
      base = new URL(baseHref, pageUrl).toString();
    } catch {
      // ignore a broken <base>
    }
  }

  // Links are collected before cleanup: menus are where most site links live.
  const links = new Map();
  const addLink = (href, text) => {
    const url = href && normalizeUrl(href, base, scope);
    if (url && !links.has(url)) links.set(url, inline(text).slice(0, 200));
  };
  $("a[href], area[href]").each((_, el) => addLink($(el).attr("href"), $(el).text() || $(el).attr("title")));
  $("iframe[src], embed[src], object[data]").each((_, el) => {
    const src = $(el).attr("src") || $(el).attr("data");
    if (/\.pdf(\?|#|$)/i.test(src || "")) addLink(src, $(el).attr("title"));
  });

  const images = new Map();
  $("img").each((_, el) => {
    const src = $(el).attr("data-src") || $(el).attr("src");
    const url = src && normalizeUrl(src, base, scope);
    if (!url || images.has(url)) return;
    const alt = inline($(el).attr("alt") || $(el).attr("title"));
    const width = Number($(el).attr("width") || 0);
    const hint = `${url} ${alt} ${inline($(el).closest("a").text())}`;
    if (IMAGE_JUNK.test(url) || (width && width < 200)) return;
    if (IMAGE_HINT.test(hint)) images.set(url, alt);
  });

  const title = inline($("title").first().text()) || inline($("h1").first().text()) || pageUrl;
  const description = inline($('meta[name="description"]').attr("content"));

  $(ALWAYS_REMOVE).remove();
  $(MENU_SELECTORS).remove();
  $(HEADER_SELECTORS).remove();
  if (!keepFooter) $(FOOTER_SELECTORS).remove();
  // Top-level <header>/<footer> are page chrome; ones inside <main>/<article> are content.
  $("header, footer").each((_, el) => {
    if ($(el).closest("main, article").length) return;
    if (keepFooter && el.tagName === "footer") return;
    $(el).remove();
  });

  // Collapse source formatting, then add our own line breaks around blocks.
  $("*").contents().each((_, node) => {
    if (node.type === "text" && !$(node).closest("pre").length) node.data = node.data.replace(/\s+/g, " ");
  });
  // Tables become "cell | cell" rows so fee tables keep their shape (innermost first).
  for (const table of $("table").get().reverse()) {
    const rows = [];
    $(table).find("tr").each((_, tr) => {
      const cells = $(tr).children("th, td").map((__, cell) => inline($(cell).text())).get().filter(Boolean);
      if (cells.length) rows.push(cells.join(" | "));
    });
    const caption = inline($(table).children("caption").text());
    $(table).replaceWith($("<div></div>").text(`\n${caption ? `${caption}\n` : ""}${rows.join("\n")}\n`));
  }
  $("br").replaceWith("\n");
  $("li").each((_, el) => {
    $(el).prepend("- ");
  });
  $(BLOCK_TAGS).each((_, el) => {
    $(el).before("\n");
    $(el).after("\n");
  });

  const body = $("body").length ? $("body") : $.root();
  let text = normalizeText(body.text());
  if (description && !text.includes(description)) text = normalizeText(`${description}\n${text}`);
  return { title, text, links: [...links], images: [...images] };
}
