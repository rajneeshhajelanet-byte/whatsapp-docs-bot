import { getInstituteRegistry } from "./lib/data.mjs";

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

export default async (request) => {
  const url = new URL(request.url);
  // Rewrites (/:code → this function) don't always forward the query param, so fall back to the path.
  const fromPath = url.pathname.split("/").filter(Boolean).pop() || "";
  const code = (url.searchParams.get("code") || (fromPath === "institute" ? "" : fromPath)).toUpperCase();
  const registry = await getInstituteRegistry();
  const institute = registry.colleges.find((college) => college.code === code);
  if (!institute) return new Response("Institute not found", { status: 404 });

  const digits = (institute.whatsappDisplayNumber || process.env.WHATSAPP_DISPLAY_NUMBER || "").replace(/\D/g, "");
  const chatUrl = digits.length >= 8 && digits.length <= 15
    ? `https://wa.me/${digits}?text=${encodeURIComponent(code)}`
    : null;
  const safeName = escapeHtml(institute.name);
  const safeCode = escapeHtml(code);
  const button = chatUrl
    ? `<a class="button" href="${chatUrl}" target="_blank" rel="noopener noreferrer">Chat on WhatsApp</a>`
    : `<p class="notice">WhatsApp chat is not configured yet.</p>`;

  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${safeName} | WhatsApp Assistant</title>
  <style>
    :root{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#14251e;background:#f3f8f5}
    body{min-height:100vh;margin:0;display:grid;place-items:center;padding:1.5rem;box-sizing:border-box}
    main{width:min(100%,34rem);box-sizing:border-box;padding:2.25rem;border:1px solid #dce9e1;border-radius:1.25rem;background:#fff;box-shadow:0 1rem 3rem #173d2b12}
    .tag{color:#227c50;font-size:.8rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
    h1{margin:.65rem 0;font-size:clamp(1.7rem,6vw,2.4rem);line-height:1.15}
    p{color:#52645b;line-height:1.6}
    .button{display:inline-block;margin-top:.75rem;padding:.85rem 1.15rem;border-radius:.7rem;background:#16834f;color:#fff;text-decoration:none;font-weight:700}
    .button:hover{background:#106a3f}.notice{font-size:.9rem}
  </style>
</head>
<body>
  <main>
    <div class="tag">Institute code · ${safeCode}</div>
    <h1>${safeName}</h1>
    <p>Ask about admissions, fees, classes, timings, and other information provided by the institute.</p>
    ${button}
  </main>
</body>
</html>`, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
};
