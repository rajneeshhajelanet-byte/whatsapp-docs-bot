import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { SiteFetcher, parseSitemap } from "../src/fetcher.mjs";
import { parseHtml } from "../src/html.mjs";
import { encodeGrayPng, extractPdf } from "../src/pdf.mjs";
import { chunkText, commonLines, estimateTokens, normalizeText, studentDataReason } from "../src/text.mjs";
import { isDenied, kindFromUrl, normalizeUrl, siteScope } from "../src/urls.mjs";
import { createFakeSite, makePdf, makeScannedPdf } from "./support/fake-site.mjs";

const scope = siteScope(["https://www.dbit.in/"]);

test("normalizeUrl keeps one canonical host, drops fragments/tracking, and rejects other sites", () => {
  assert.equal(normalizeUrl("https://dbit.in/about.html#x?utm_source=a", "https://www.dbit.in/", scope), "https://www.dbit.in/about.html");
  assert.equal(normalizeUrl("/index.html?utm_campaign=x&b=2&a=1", "https://www.dbit.in/x/", scope), "https://www.dbit.in/?a=1&b=2");
  assert.equal(normalizeUrl("./images/pdf/Mandatory Disclosure.pdf", "https://www.dbit.in/", scope),
    "https://www.dbit.in/images/pdf/Mandatory%20Disclosure.pdf");
  assert.equal(normalizeUrl("https://placement.dbit.in/", "https://www.dbit.in/", scope), null);
  assert.equal(normalizeUrl("mailto:office@dbit.in", "https://www.dbit.in/", scope), null);
  assert.equal(normalizeUrl("https://evil.example/dbit.in", "https://www.dbit.in/", scope), null);
});

test("kindFromUrl and isDenied", () => {
  assert.equal(kindFromUrl("https://www.dbit.in/a/b.PDF"), "pdf");
  assert.equal(kindFromUrl("https://www.dbit.in/notice.jpg"), "image");
  assert.equal(kindFromUrl("https://www.dbit.in/a.docx"), "skip");
  assert.equal(kindFromUrl("https://www.dbit.in/admission"), "html");
  for (const url of ["https://x.in/student-login", "https://x.in/results.html", "https://x.in/exam/Merit%20List.pdf", "https://x.in/wp-admin/"]) {
    assert.equal(isDenied(url), true, url);
  }
  for (const url of ["https://x.in/admission.html", "https://x.in/fees.pdf", "https://x.in/course-structure.html"]) {
    assert.equal(isDenied(url), false, url);
  }
});

test("parseHtml removes menus/header/footer, keeps tables as rows and collects links + notice images", () => {
  const html = `<html><head><title>Fees | DBIT</title></head><body>
    <header class="page-head"><nav><a href="/about.html">About us</a></nav></header>
    <div class="rd-navbar-wrap"><a href="/dept.html">Departments</a></div>
    <main><h1>Fee structure</h1><p>Fees for
      2026-27   are below.</p>
      <table><tr><th>Course</th><th>Fee</th></tr><tr><td>B.Tech</td><td>1,50,000</td></tr></table>
      <img src="/images/fee-notice.jpg" alt="Fee notice"><img src="/images/logo.png" alt="logo">
      <a href="/docs/fees.pdf">Download fee PDF</a></main>
    <footer class="page-footer">Kurla, Mumbai</footer></body></html>`;
  const parsed = parseHtml(html, "https://www.dbit.in/fees.html", scope);
  assert.equal(parsed.title, "Fees | DBIT");
  assert.match(parsed.text, /Fees for 2026-27 are below\./);
  assert.match(parsed.text, /Course \| Fee\nB\.Tech \| 1,50,000/);
  assert.doesNotMatch(parsed.text, /About us|Departments|Kurla/);
  const links = Object.fromEntries(parsed.links);
  assert.equal(links["https://www.dbit.in/about.html"], "About us"); // menu links are still followed
  assert.equal(links["https://www.dbit.in/docs/fees.pdf"], "Download fee PDF");
  assert.deepEqual(parsed.images.map(([u]) => u), ["https://www.dbit.in/images/fee-notice.jpg"]);
  const home = parseHtml(html, "https://www.dbit.in/", scope, { keepFooter: true });
  assert.match(home.text, /Kurla, Mumbai/);
});

test("chunkText makes ~500-token chunks with overlap and never loses text", () => {
  const sentences = Array.from({ length: 300 }, (_, i) => `Sentence number ${i} talks about the college fee structure and rules.`);
  const text = sentences.join(" ");
  const chunks = chunkText(text, { maxTokens: 500, overlapTokens: 60 });
  assert.ok(chunks.length > 3);
  for (const chunk of chunks) assert.ok(estimateTokens(chunk) <= 500 + 70, `chunk too big: ${estimateTokens(chunk)}`);
  for (let i = 1; i < chunks.length; i++) {
    const tail = chunks[i - 1].slice(-100).split(" ").slice(2).join(" ");
    assert.ok(chunks[i].startsWith(tail.slice(0, 40)) || chunks[i].includes(tail.slice(0, 40)), "missing overlap");
  }
  for (const s of sentences) assert.ok(chunks.some((c) => c.includes(s)), `lost: ${s}`);
  assert.deepEqual(chunkText("short text"), ["short text"]);
  assert.deepEqual(chunkText(""), []);
});

test("normalizeText and commonLines", () => {
  assert.equal(normalizeText("  a   b \r\n\r\n\r\n\n c\nc\n|\n- \nd"), "a b\n\nc\n\nd");
  assert.deepEqual([...commonLines(["menu\nA\nfooter", "menu\nB\nfooter", "menu\nC\nfooter"])].sort(), ["footer", "menu"]);
});

test("studentDataReason flags result sheets but not admission rules", () => {
  const rows = Array.from({ length: 15 }, (_, i) => `2026CE${1000 + i} | S2026${50000 + i} | Name ${i} | 8.${i}`).join("\n");
  assert.ok(studentDataReason(`Roll No | Seat No | Name | SGPA\n${rows}`));
  assert.equal(studentDataReason("Admission rules: the merit list is published on the website. Minimum CGPA 6.5. Call 02225209000."), null);
});

test("encodeGrayPng writes a valid, downscaled grayscale PNG", async () => {
  const width = 400;
  const height = 100;
  const rgba = new Uint8Array(width * height * 4).fill(255);
  for (let i = 0; i < width * height; i += 7) rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = 0;
  const png = await encodeGrayPng(rgba, width, height, 200);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer, png.byteOffset);
  assert.equal(view.getUint32(16), 200); // IHDR width
  assert.equal(view.getUint32(20), 50); // IHDR height
  assert.equal(png[25], 0); // color type grayscale
  const idatLength = view.getUint32(33);
  const raw = zlib.inflateSync(png.subarray(41, 41 + idatLength));
  assert.equal(raw.length, (200 + 1) * 50);
});

test("extractPdf reads a text PDF without OCR", async () => {
  let ocrCalls = 0;
  const pdf = await extractPdf(makePdf(["Fee structure 2026-27", "Tuition fee is Rs 1,50,000."]), { ocr: async () => { ocrCalls++; return ""; } });
  assert.match(pdf.text, /Tuition fee is Rs 1,50,000\./);
  assert.equal(pdf.totalPages, 1);
  assert.equal(ocrCalls, 0);
});

test("extractPdf OCRs a scanned page from its embedded image", async () => {
  const seen = [];
  const pdf = await extractPdf(makeScannedPdf(), {
    ocr: async (png, mime) => {
      seen.push({ mime, signature: [...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("") });
      return "NOTICE: Fee payment last date 31 July 2026";
    },
  });
  assert.deepEqual(seen, [{ mime: "image/png", signature: "PNG" }]);
  assert.equal(pdf.ocrPages, 1);
  assert.match(pdf.text, /Fee payment last date 31 July 2026/);
});

test("parseSitemap reads urlsets and sitemap indexes", () => {
  assert.deepEqual(parseSitemap("<urlset><url><loc> https://a.in/x?a=1&amp;b=2 </loc></url></urlset>"), { isIndex: false, locs: ["https://a.in/x?a=1&b=2"] });
  assert.equal(parseSitemap("<sitemapindex><sitemap><loc>https://a.in/s.xml</loc></sitemap></sitemapindex>").isIndex, true);
});

test("SiteFetcher obeys robots.txt, waits between requests and stays on the site", async () => {
  const site = createFakeSite();
  const fetcher = new SiteFetcher(siteScope(["https://college-a.example/"]), { fetchImpl: site.fetch, delayMs: 120 });
  assert.equal(await fetcher.allowed("https://college-a.example/private/secret.html"), false);
  assert.equal(await fetcher.allowed("https://college-a.example/about.html"), true);
  await fetcher.get("https://college-a.example/", { maxBytes: 1e6 });
  await fetcher.get("https://college-a.example/about.html", { maxBytes: 1e6 });
  const times = site.requested.map((r) => r.at);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 110, `only ${times[i] - times[i - 1]} ms between requests`);
  assert.ok(site.requested.every((r) => /CollegeSiteRAG/.test(r.ua)));
  const blocked = await fetcher.get("https://college-a.example/private/secret.html", { maxBytes: 1e6 });
  assert.equal(blocked.skipped, "blocked by robots.txt");
  assert.ok(!site.requested.some((r) => r.url.includes("/private/")));
  const tooBig = await fetcher.get("https://college-a.example/about.html", { maxBytes: 10 });
  assert.match(tooBig.skipped, /larger than/);
});
