import test from "node:test";
import assert from "node:assert/strict";
import {
  convertDocument,
  createWebsiteImportJob,
  crawlWebsiteBatch,
  isAllowedHost,
  canCrawlUrl,
  parseRobotsTxt,
  readLiveWebsiteSources,
} from "../netlify/functions/lib/website-crawler.mjs";
import {
  deleteImportJob,
  deleteImportedDocument,
  listImportedDocuments,
} from "../netlify/functions/lib/website-import-store.mjs";
import { listInstituteDocs } from "../netlify/functions/lib/data.mjs";

const resolver = async () => [{ address: "93.184.216.34", family: 4 }];
const noDelay = async () => {};
const content = [
  "Tuition fees and admission information for the institute.",
  "Students can review the published fee schedule and contact the office for assistance.",
  "The academic office shares course details, eligibility requirements, application dates,",
  "payment instructions, and campus information through official notices and updates.",
].join(" ");

function html(title, body) {
  return `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
}

function response(body, contentType = "text/html; charset=utf-8", status = 200) {
  return new Response(body, { status, headers: { "content-type": contentType } });
}

async function createJob(options = {}) {
  return createWebsiteImportJob({
    collegeCode: "DBIT",
    sourceUrl: "https://www.dbit.in/",
    maxPages: 10,
    includeFiles: true,
    requestedBy: "test",
    resolveHost: resolver,
    ...options,
  });
}

async function cleanup(job) {
  if (!job) return;
  for (const document of await listImportedDocuments(job.collegeCode)) {
    if (document.importJobId === job.id) {
      await deleteImportedDocument(job.collegeCode, document.id);
    }
  }
  await deleteImportJob(job.id);
}

test("respects robots rules and stays within the configured college domain", () => {
  const rules = parseRobotsTxt("User-agent: *\nDisallow: /private\nAllow: /private/public");
  assert.equal(canCrawlUrl(new URL("https://www.dbit.in/private"), "dbit.in", rules.rules), false);
  assert.equal(canCrawlUrl(new URL("https://www.dbit.in/private/public"), "dbit.in", rules.rules), true);
  assert.equal(isAllowedHost("dept.dbit.in", "www.dbit.in"), true);
  assert.equal(isAllowedHost("dbit.in.attacker.example", "www.dbit.in"), false);
});

test("reads relevant live pages for a question without saving them as imported documents", async () => {
  const baseline = await listImportedDocuments("DBIT");
  const requested = [];
  const fetchImpl = async (rawUrl) => {
    const url = new URL(rawUrl);
    requested.push(url.href);
    if (url.pathname === "/robots.txt") return response("User-agent: *\n", "text/plain");
    if (url.pathname === "/") {
      return response(html("Don Bosco Institute", `<p>${content}</p><a href="/fees">Fee schedule</a><a href="https://attacker.example/private">Private</a>`));
    }
    if (url.pathname === "/fees") {
      return response(html("Tuition Fees", `<p>${content} Tuition fees are published by the college office.</p>`));
    }
    throw new Error(`Unexpected request: ${url.href}`);
  };

  const result = await readLiveWebsiteSources(
    ["https://www.dbit.in/"],
    "What are the tuition fees?",
    { fetchImpl, resolveHost: resolver, sleep: noDelay },
  );
  const after = await listImportedDocuments("DBIT");

  assert.equal(result.errors.length, 0);
  assert.equal(result.documents.length, 2);
  assert.match(result.documents[1].content, /Tuition fees are published/u);
  assert.ok(requested.includes("https://www.dbit.in/fees"));
  assert.ok(!requested.some((url) => url.includes("attacker.example")));
  assert.equal(after.length, baseline.length);
});

test("attaches a relevant live website image for Gemini without persisting it", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=",
    "base64",
  );
  const fetchImpl = async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.pathname === "/robots.txt") return response("User-agent: *\n", "text/plain");
    if (url.pathname === "/fee-chart.png") return response(png, "image/png");
    throw new Error(`Unexpected request: ${url.href}`);
  };
  const result = await readLiveWebsiteSources(
    ["https://www.dbit.in/fee-chart.png"],
    "Explain this fees chart",
    { fetchImpl, resolveHost: resolver, sleep: noDelay },
  );

  assert.equal(result.errors.length, 0);
  assert.equal(result.media.length, 1);
  assert.equal(result.media[0].mimeType, "image/png");
  assert.equal(Buffer.from(result.media[0].data, "base64").toString("base64"), result.media[0].data);
});

test("crawls a small site, skips robots-blocked and external URLs, and removes duplicates", async () => {
  const job = await createJob();
  const requested = [];
  const sitemap = `<urlset>
    <url><loc>https://www.dbit.in/</loc></url>
    <url><loc>https://www.dbit.in/about</loc></url>
    <url><loc>https://www.dbit.in/blocked</loc></url>
  </urlset>`;
  const fetchImpl = async (rawUrl) => {
    const url = new URL(rawUrl);
    requested.push(url.href);
    if (url.pathname === "/robots.txt") {
      return response("User-agent: *\nDisallow: /blocked\nSitemap: https://www.dbit.in/sitemap.xml", "text/plain");
    }
    if (url.pathname === "/sitemap.xml") return response(sitemap, "application/xml");
    if (url.pathname === "/") {
      return response(html(`Fees ${job.id}`, `<p>${content}</p><a href="/about">About</a><a href="/blocked">Blocked</a><a href="https://example.net/private">External</a>`));
    }
    if (url.pathname === "/about") return response(html(`Fees ${job.id}`, `<p>${content}</p>`));
    throw new Error(`Unexpected request: ${url.href}`);
  };

  try {
    const result = await crawlWebsiteBatch(job.id, {
      fetchImpl,
      resolveHost: resolver,
      sleep: noDelay,
    });
    const documents = (await listImportedDocuments("DBIT"))
      .filter((document) => document.importJobId === job.id);
    assert.equal(result.status, "completed");
    assert.equal(result.pagesRead, 2);
    assert.ok(result.skipped > 0);
    assert.equal(result.duplicates, 1);
    assert.equal(documents.length, 1);
    assert.equal(documents[0].status, "pending_review");
    assert.ok(!requested.some((url) => url.includes("/blocked")));
    assert.ok(!requested.some((url) => url.includes("example.net")));
    const botDocsBeforeApproval = await listInstituteDocs("DBIT", "docs/DBIT");
    assert.ok(!botDocsBeforeApproval.some((doc) => doc.name === documents[0].filename));

    documents[0].status = "approved";
    const { saveImportedDocument } = await import("../netlify/functions/lib/website-import-store.mjs");
    await saveImportedDocument(documents[0], null);
    const botDocsAfterApproval = await listInstituteDocs("DBIT", "docs/DBIT");
    assert.ok(botDocsAfterApproval.some((doc) => doc.name === documents[0].filename));
  } finally {
    await cleanup(job);
  }
});

test("re-sync skips unchanged pages and creates a pending version for changed content", async () => {
  const initialJob = await createJob({ maxPages: 1 });
  let pageBody = `<p>${content}</p>`;
  let unchangedJob;
  let changedJob;
  const fetchImpl = async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.pathname === "/robots.txt") return response("User-agent: *\n", "text/plain");
    if (url.pathname === "/sitemap.xml") return response("<urlset></urlset>", "application/xml");
    if (url.pathname === "/") return response(html("Fees", pageBody));
    throw new Error(`Unexpected request: ${url.href}`);
  };
  try {
    await crawlWebsiteBatch(initialJob.id, { fetchImpl, resolveHost: resolver, sleep: noDelay });
    const original = (await listImportedDocuments("DBIT"))
      .find((document) => document.importJobId === initialJob.id);
    assert.ok(original);
    original.status = "approved";
    const { saveImportedDocument } = await import("../netlify/functions/lib/website-import-store.mjs");
    await saveImportedDocument(original, null);

    unchangedJob = await createJob({ maxPages: 1, resync: true });
    const unchangedResult = await crawlWebsiteBatch(unchangedJob.id, {
      fetchImpl,
      resolveHost: resolver,
      sleep: noDelay,
    });
    assert.equal(unchangedResult.unchanged, 1);

    pageBody = `<p>${content} Updated application deadlines and a revised published fee schedule are now available.</p>`;
    changedJob = await createJob({ maxPages: 1, resync: true });
    const changedResult = await crawlWebsiteBatch(changedJob.id, {
      fetchImpl,
      resolveHost: resolver,
      sleep: noDelay,
    });
    assert.equal(changedResult.unchanged, 0);
    const versions = (await listImportedDocuments("DBIT"))
      .filter((document) => document.sourceUrl === "https://www.dbit.in/");
    assert.equal(versions.filter((document) => document.status === "pending_review").length, 1);
    assert.ok(versions.some((document) => document.status === "approved" && document.importJobId === initialJob.id));
  } finally {
    await cleanup(initialJob);
    await cleanup(unchangedJob);
    await cleanup(changedJob);
  }
});

test("merges very small pages by category and discards pages with likely student data", async () => {
  const smallJob = await createJob({ maxPages: 3 });
  const personalJob = await createJob({ maxPages: 1 });
  const smallFetch = async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.pathname === "/robots.txt") return response("User-agent: *\n", "text/plain");
    if (url.pathname === "/sitemap.xml") return response("<urlset></urlset>", "application/xml");
    if (url.pathname === "/") {
      return response(html("Admission", '<p>Admission details and application dates.</p><a href="/short">More</a>'));
    }
    if (url.pathname === "/short") return response(html("Admission notice", "<p>Submit forms at the office.</p>"));
    throw new Error(`Unexpected request: ${url.href}`);
  };
  const personalFetch = async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.pathname === "/robots.txt") return response("User-agent: *\n", "text/plain");
    if (url.pathname === "/sitemap.xml") return response("<urlset></urlset>", "application/xml");
    if (url.pathname === "/") {
      return response(html("Results", "<p>Student Roll No: 204, Marks: 87. Personal result details.</p>"));
    }
    throw new Error(`Unexpected request: ${url.href}`);
  };
  try {
    await crawlWebsiteBatch(smallJob.id, {
      fetchImpl: smallFetch,
      resolveHost: resolver,
      sleep: noDelay,
    });
    const summaries = (await listImportedDocuments("DBIT"))
      .filter((document) => document.importJobId === smallJob.id);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].category, "admission");
    assert.equal(summaries[0].sourceUrls.length, 2);

    await crawlWebsiteBatch(personalJob.id, {
      fetchImpl: personalFetch,
      resolveHost: resolver,
      sleep: noDelay,
    });
    const flagged = (await listImportedDocuments("DBIT"))
      .find((document) => document.importJobId === personalJob.id);
    assert.equal(flagged.personalDataSkipped, true);
    assert.equal(flagged.markdown, "");
  } finally {
    await cleanup(smallJob);
    await cleanup(personalJob);
  }
});

test("converts a text-based PDF to Markdown text", async () => {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    null,
  ];
  const stream = "BT /F1 12 Tf 72 720 Td (Admissions and fees information) Tj ET";
  objects[4] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\r\n0 ${objects.length + 1}\r\n0000000000 65535 f \r\n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \r\n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  const result = await convertDocument(Buffer.from(pdf), "pdf");
  assert.match(result.markdown, /Admissions and fees information/u);
  assert.equal(result.needsManualReview, false);
});

test("attaches a scanned live PDF for Gemini visual reading", async () => {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>",
    null,
  ];
  const stream = "q Q";
  objects[3] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\r\n0 ${objects.length + 1}\r\n0000000000 65535 f \r\n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \r\n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  const pdfBuffer = Buffer.from(pdf);
  const fetchImpl = async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.pathname === "/robots.txt") return response("User-agent: *\n", "text/plain");
    if (url.pathname === "/scanned.pdf") return response(pdfBuffer, "application/pdf");
    throw new Error(`Unexpected request: ${url.href}`);
  };
  const result = await readLiveWebsiteSources(
    ["https://www.dbit.in/scanned.pdf"],
    "What does this fees document say?",
    { fetchImpl, resolveHost: resolver, sleep: noDelay },
  );

  assert.equal(result.errors.length, 0);
  assert.equal(result.media.length, 1);
  assert.equal(result.media[0].mimeType, "application/pdf");
});
