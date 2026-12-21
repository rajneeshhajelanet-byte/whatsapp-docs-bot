// Live isolation check against the DEPLOYED Worker (after both colleges are synced):
//   SITE_RAG_URL=https://... SITE_RAG_TOKEN=... node scripts/isolation-check.mjs \
//     --a DBIT --a-host dbit.in --b NARAYANA --question "What is the fee for B.Tech Computer Engineering?"
// Pick a question whose answer exists ONLY on college A's website. Exit code 1 on any leak.

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, all) =>
  (value.startsWith("--") ? [...pairs, [value.slice(2), all[i + 1]]] : pairs), []));
const { a, b, question } = args;
const aHost = args["a-host"];
const { SITE_RAG_URL, SITE_RAG_TOKEN } = process.env;
if (!a || !b || !aHost || !question || !SITE_RAG_URL || !SITE_RAG_TOKEN) {
  console.error("Usage: SITE_RAG_URL=... SITE_RAG_TOKEN=... node scripts/isolation-check.mjs --a CODE --a-host domain --b CODE --question \"...\"");
  process.exit(2);
}

async function query(collegeId) {
  const response = await fetch(new URL("query", SITE_RAG_URL.replace(/\/?$/, "/")), {
    method: "POST",
    headers: { Authorization: `Bearer ${SITE_RAG_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ collegeId, question }),
  });
  if (!response.ok) throw new Error(`${collegeId}: HTTP ${response.status} ${await response.text()}`);
  return response.json();
}

const sources = (result) => (result.matches || []).map((m) => m.url);

const control = await query(a);
console.log(`[${a}] ${control.matches?.length || 0} matches: ${sources(control).join(", ") || "(none)"}\n`);
if (!sources(control).some((u) => u.includes(aHost))) {
  console.warn(`Warning: ${a} found nothing on ${aHost} either; pick a question its website answers, or the check proves little.`);
}

const result = await query(b);
console.log(`[${b}] ${result.matches?.length || 0} matches: ${sources(result).join(", ") || "(none)"}\n`);
if (JSON.stringify(result).includes(aHost)) {
  console.error(`FAIL: ${b} got chunks from ${aHost}.`);
  process.exit(1);
}
console.log(`PASS: ${b} got no chunk from ${aHost}.`);
