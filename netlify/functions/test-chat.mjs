// Local-only browser chat for testing institute answers without WhatsApp.
// Disabled outside `netlify dev` so it is never reachable on the deployed site.

import { getInstituteRegistry, getInstitutes } from "./lib/data.mjs";
import { askGemini } from "./lib/gemini.mjs";

const isLocalDev = () => process.env.NETLIFY_DEV === "true" || process.env.CONTEXT === "dev";

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Test chat | WhatsApp Docs Bot</title>
  <style>
    :root{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#14251e;background:#efeae2}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:flex;justify-content:center}
    main{width:min(100%,40rem);display:flex;flex-direction:column;height:100vh;background:#efeae2}
    header{padding:.9rem 1rem;background:#075e54;color:#fff;display:flex;gap:.75rem;align-items:center}
    header strong{flex:1;font-size:1.05rem}
    select{padding:.45rem;border-radius:.4rem;border:0;font:inherit}
    #log{flex:1;overflow-y:auto;padding:1rem;display:flex;flex-direction:column;gap:.5rem}
    .msg{max-width:80%;padding:.55rem .8rem;border-radius:.6rem;line-height:1.45;white-space:pre-wrap;box-shadow:0 1px 1px #0001}
    .me{align-self:flex-end;background:#d9fdd3}
    .bot{align-self:flex-start;background:#fff}
    .note{align-self:center;font-size:.8rem;color:#5d6e64;background:#fff8;padding:.3rem .7rem;border-radius:.5rem}
    form{display:flex;gap:.5rem;padding:.75rem;background:#f0f2f5}
    input{flex:1;padding:.75rem 1rem;border:0;border-radius:1.5rem;font:inherit}
    button{padding:.7rem 1.1rem;border:0;border-radius:1.5rem;background:#16834f;color:#fff;font:inherit;font-weight:700;cursor:pointer}
    button:disabled{opacity:.6;cursor:wait}
  </style>
</head>
<body>
  <main>
    <header><strong>Test chat (local only)</strong><select id="code" aria-label="Institute"></select></header>
    <div id="log" aria-live="polite"></div>
    <form id="form">
      <input id="q" placeholder="Type a question, e.g. Class 5 fees kitni hai?" autocomplete="off" required>
      <button id="send">Send</button>
    </form>
  </main>
  <script>
    const log = document.getElementById("log"), sel = document.getElementById("code");
    const add = (text, cls) => { const d = document.createElement("div"); d.className = "msg " + cls; d.textContent = text; log.append(d); log.scrollTop = log.scrollHeight; return d; };
    const note = (t) => { const d = document.createElement("div"); d.className = "note"; d.textContent = t; log.append(d); };
    fetch("/test-chat?list=1").then(r => r.json()).then(list => {
      for (const [code, name] of Object.entries(list)) sel.add(new Option(name + " (" + code + ")", code));
      sel.value = new URLSearchParams(location.search).get("code")?.toUpperCase() || sel.value;
      note("Connected to " + sel.options[sel.selectedIndex].text);
    });
    sel.onchange = () => note("Switched to " + sel.options[sel.selectedIndex].text);
    document.getElementById("form").onsubmit = async (e) => {
      e.preventDefault();
      const q = document.getElementById("q"), btn = document.getElementById("send"), question = q.value.trim();
      if (!question) return;
      add(question, "me"); q.value = ""; btn.disabled = true;
      const pending = add("…", "bot");
      try {
        const r = await fetch("/test-chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: sel.value, question }) });
        const data = await r.json();
        pending.textContent = data.answer || ("Error: " + (data.error || r.status));
      } catch (err) { pending.textContent = "Error: " + err.message; }
      btn.disabled = false; q.focus();
    };
  </script>
</body>
</html>`;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

export default async (request) => {
  if (!isLocalDev()) return new Response("Not Found", { status: 404 });

  const url = new URL(request.url);
  if (request.method === "GET") {
    if (url.searchParams.get("list")) return json(await getInstitutes());
    return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Bad request" }, 400);
  }
  const code = String(body?.code || "").toUpperCase();
  const question = String(body?.question || "").trim().slice(0, 2000);
  const registry = await getInstituteRegistry();
  const college = registry.colleges.find((item) => item.code === code);
  if (!college) return json({ error: "Unknown institute code" }, 404);
  if (!question) return json({ error: "Question is empty" }, 400);

  try {
    const answer = await askGemini(
      question,
      college.name,
      code,
      college.knowledgeSource,
      registry.liveWebsiteSources?.[code]?.urls || [],
      registry.googleDriveSources?.[code] || null,
    );
    return answer ? json({ answer }) : json({ error: "Gemini returned no answer — check the netlify dev terminal" }, 502);
  } catch (error) {
    return json({ error: error.message }, 500);
  }
};

export const config = { path: "/test-chat" };
