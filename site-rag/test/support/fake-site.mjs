// A tiny fake college website served through a stubbed fetch, plus a minimal PDF builder.

export function makePdf(lines) {
  const escape = (s) => s.replace(/[()\\]/g, "\\$&");
  const content = `BT /F1 12 Tf 72 720 Td ${lines.map((line, i) => `${i ? "0 -16 Td " : ""}(${escape(line)}) Tj`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((object, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, "latin1"));
}

/** A one-page "scanned" PDF: a 300x300 grayscale image and no text layer. */
export function makeScannedPdf() {
  const size = 300;
  const pixels = Buffer.alloc(size * size, 255);
  for (let y = 100; y < 140; y++) for (let x = 40; x < 260; x++) pixels[y * size + x] = 0; // a dark "line of text"
  const content = `q ${size} 0 0 ${size} 72 400 cm /Im1 Do Q`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width ${size} /Height ${size} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n${pixels.toString("latin1")}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((object, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, "latin1"));
}

const layout = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>
<header class="page-head"><nav class="rd-navbar"><ul>
  <li><a href="/">Home</a></li><li><a href="/about.html">About</a></li><li><a href="/contact.html">Contact</a></li>
  <li><a href="/docs/fees.pdf">Fee structure</a></li><li><a href="/private/secret.html">Staff</a></li>
  <li><a href="/results.html">Exam results</a></li><li><a href="/notice.html">Notice</a></li>
  <li><a href="https://other.example/">Partner</a></li>
</ul></nav></header>
<div class="ticker">Admissions open for 2027 - apply now</div>
<main>${body}</main>
<footer class="page-footer"><p>Kurla West, Mumbai 400070. Phone 022-12345678</p></footer>
</body></html>`;

export function createFakeSite(origin = "https://college-a.example") {
  const pages = {
    "/robots.txt": { type: "text/plain", body: `User-agent: *\nDisallow: /private/\nSitemap: ${origin}/sitemap.xml\n` },
    "/sitemap.xml": {
      type: "application/xml",
      body: `<?xml version="1.0"?><urlset><url><loc>${origin}/about.html</loc></url><url><loc>${origin}/hidden.html</loc></url></urlset>`,
    },
    "/": { type: "text/html", body: layout("College A | Home", "<h1>Welcome to College A</h1><p>We offer B.Tech programmes in four branches.</p>") },
    "/about.html": { type: "text/html", body: layout("About College A", "<h1>About</h1><p>College A was founded in 2001 by the Salesian society and is affiliated to Mumbai University.</p>") },
    "/contact.html": { type: "text/html", body: layout("Contact", "<h1>Contact</h1><p>Write to the admission office for any query about seats and intake.</p>") },
    "/hidden.html": { type: "text/html", body: layout("Hostel", "<h1>Hostel</h1><p>The girls hostel fee is Rs 90,000 per year including mess.</p>") },
    "/notice.html": {
      type: "text/html",
      body: layout("Merit list", `<table><tr><th>Roll No</th><th>Seat No</th><th>Name</th></tr>${
        Array.from({ length: 12 }, (_, i) => `<tr><td>2026CE${String(1000 + i)}</td><td>S2026${String(50000 + i)}</td><td>Student ${i}</td></tr>`).join("")
      }</table>`),
    },
    "/docs/fees.pdf": { type: "application/pdf", body: makePdf(["Fee structure 2026-27", "Tuition fee for B.Tech is Rs 1,50,000 per year."]) },
    "/private/secret.html": { type: "text/html", body: "<p>secret</p>" },
    "/results.html": { type: "text/html", body: "<p>results</p>" },
  };
  const requested = [];
  async function fetch(input, init = {}) {
    const url = new URL(String(input));
    requested.push({ url: url.toString(), ua: init.headers?.["User-Agent"], at: Date.now() });
    if (url.origin !== origin) return new Response("nope", { status: 500 });
    const page = pages[url.pathname];
    if (!page) return new Response("not found", { status: 404 });
    return new Response(page.body, { status: 200, headers: { "content-type": page.type } });
  }
  return { pages, requested, fetch, layout };
}
