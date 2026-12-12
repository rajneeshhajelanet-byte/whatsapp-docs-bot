const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_CHUNKS_PER_SYNC = 1500;
const MAX_SEARCH_RESULTS = 8;
const SEARCH_STOP_WORDS = new Set([
  "about", "after", "are", "can", "could", "does", "for", "from", "have", "how",
  "is", "it", "me", "of", "on", "please", "tell", "that", "the", "their", "there",
  "this", "to", "what", "when", "where", "which", "who", "with", "would",
]);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function authorized(request, env) {
  const expected = env.RAG_INDEX_TOKEN;
  const provided = request.headers.get("authorization") || "";
  return Boolean(expected && provided === `Bearer ${expected}`);
}

function validCollegeCode(value) {
  return typeof value === "string" && /^[A-Z0-9]{2,12}$/.test(value);
}

function validFolderId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{10,200}$/.test(value);
}

function searchExpression(question) {
  const terms = [...new Set(String(question || "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) || [])]
    .filter((term) => term.length > 1 && !SEARCH_STOP_WORDS.has(term))
    .slice(0, 20);
  return terms.length ? terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ") : "";
}

function validateChunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length > MAX_CHUNKS_PER_SYNC) {
    throw new Error(`Send no more than ${MAX_CHUNKS_PER_SYNC} text chunks per source sync.`);
  }
  return chunks.map((chunk) => {
    if (!chunk || typeof chunk !== "object" ||
      typeof chunk.fileId !== "string" || chunk.fileId.length > 256 ||
      typeof chunk.name !== "string" || chunk.name.length > 500 ||
      typeof chunk.sourceUrl !== "string" || !chunk.sourceUrl.startsWith("https://") ||
      typeof chunk.text !== "string" || chunk.text.length < 1 || chunk.text.length > 6000 ||
      typeof chunk.modifiedTime !== "string" || chunk.modifiedTime.length > 80) {
      throw new Error("A Drive text chunk has invalid metadata or content.");
    }
    return chunk;
  });
}

async function replaceSource(env, body) {
  const collegeCode = String(body.collegeCode || "").toUpperCase();
  const folderId = body.folderId;
  if (!validCollegeCode(collegeCode) || !validFolderId(folderId)) {
    return json({ error: "Valid college code and Drive folder ID are required." }, 400);
  }
  let chunks;
  try {
    chunks = validateChunks(body.chunks);
  } catch (error) {
    return json({ error: error.message }, 400);
  }
  const statements = [
    env.DB.prepare("DELETE FROM rag_chunks WHERE college_code = ? AND folder_id = ?")
      .bind(collegeCode, folderId),
  ];
  for (let offset = 0; offset < chunks.length; offset += 25) {
    const batch = chunks.slice(offset, offset + 25);
    const values = batch.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
    const bindings = batch.flatMap((chunk) => [
      collegeCode,
      folderId,
      chunk.fileId,
      chunk.sourceUrl,
      chunk.name,
      chunk.modifiedTime,
      chunk.text,
    ]);
    statements.push(env.DB.prepare(
      `INSERT INTO rag_chunks
       (college_code, folder_id, file_id, source_url, file_name, modified_time, chunk_text)
       VALUES ${values}`,
    ).bind(...bindings));
  }
  await env.DB.batch(statements);
  return json({ collegeCode, folderId, chunksIndexed: chunks.length });
}

async function searchSource(env, body) {
  const collegeCode = String(body.collegeCode || "").toUpperCase();
  const folderId = body.folderId;
  if (!validCollegeCode(collegeCode) || !validFolderId(folderId)) {
    return json({ error: "Valid college code and Drive folder ID are required." }, 400);
  }
  const expression = searchExpression(body.question);
  if (!expression) return json({ results: [] });
  const result = await env.DB.prepare(
    `SELECT source_url AS sourceUrl, file_name AS name, chunk_text AS content,
            bm25(rag_chunks) AS score
     FROM rag_chunks
     WHERE college_code = ? AND folder_id = ? AND rag_chunks MATCH ?
     ORDER BY score
     LIMIT ?`,
  ).bind(collegeCode, folderId, expression, MAX_SEARCH_RESULTS).all();
  return json({ results: result.results || [] });
}

async function clearSource(env, body) {
  const collegeCode = String(body.collegeCode || "").toUpperCase();
  const folderId = body.folderId;
  if (!validCollegeCode(collegeCode) || !validFolderId(folderId)) {
    return json({ error: "Valid college code and Drive folder ID are required." }, 400);
  }
  const result = await env.DB.prepare(
    "DELETE FROM rag_chunks WHERE college_code = ? AND folder_id = ?",
  ).bind(collegeCode, folderId).run();
  return json({ collegeCode, folderId, deleted: result.meta?.changes || 0 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }
    if (!authorized(request, env)) return json({ error: "Unauthorized." }, 401);
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > MAX_BODY_BYTES) return json({ error: "Request body is too large." }, 413);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Send valid JSON." }, 400);
    }
    if (new TextEncoder().encode(JSON.stringify(body)).byteLength > MAX_BODY_BYTES) {
      return json({ error: "Request body is too large." }, 413);
    }
    try {
      if (url.pathname === "/sync") return await replaceSource(env, body);
      if (url.pathname === "/search") return await searchSource(env, body);
      if (url.pathname === "/clear") return await clearSource(env, body);
      return json({ error: "Not found." }, 404);
    } catch (error) {
      console.error("RAG index request failed", error.message);
      return json({ error: "RAG index request failed." }, 500);
    }
  },
};

export { searchExpression, validateChunks };
