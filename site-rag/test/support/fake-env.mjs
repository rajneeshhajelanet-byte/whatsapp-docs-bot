// In-memory stand-ins for the Worker bindings, so the real Worker code runs under `node --test`:
//   DB        -> node:sqlite with the real migration applied
//   VECTORIZE -> brute-force cosine search that honors namespace + metadata filters (or ignores
//                them, with honorFilters:false, to prove store.mjs still drops foreign rows)
//   AI        -> deterministic bag-of-words embeddings, an extractive "chat" model, fixed Whisper text
import fs from "node:fs";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";

let stubRegistered = false;
/** Lets Node import modules that `import ... from "cloudflare:workers"`. */
export function registerCloudflareStub() {
  if (stubRegistered) return;
  stubRegistered = true;
  const stub = "data:text/javascript,export class WorkflowEntrypoint { constructor(ctx, env) { this.env = env; } }";
  const hooks = `export async function resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: ${JSON.stringify(stub)}, shortCircuit: true };
    return next(specifier, context);
  }`;
  register(`data:text/javascript,${encodeURIComponent(hooks)}`);
}

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);

/** In-memory D1. With no argument, applies every site-rag migration in order. */
export function createFakeD1(migrationUrl = null) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const files = migrationUrl ? [migrationUrl] : fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()
    .map((f) => new URL(f, MIGRATIONS_DIR));
  for (const file of files) db.exec(fs.readFileSync(file, "utf8"));
  const log = [];
  const statement = (sql, params = []) => ({
    sql,
    bind: (...values) => statement(sql, values),
    async all() {
      log.push(sql);
      return { results: db.prepare(sql).all(...params).map((row) => ({ ...row })) };
    },
    async first() {
      log.push(sql);
      const row = db.prepare(sql).get(...params);
      return row ? { ...row } : null;
    },
    async run() {
      log.push(sql);
      const info = db.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes) } };
    },
  });
  return {
    log,
    sqlite: db,
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

const cosine = (a, b) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

export function createFakeVectorize({ honorFilters = true } = {}) {
  const vectors = new Map();
  const queries = [];
  return {
    vectors,
    queries,
    async upsert(items) {
      for (const item of items) vectors.set(item.id, structuredClone(item));
      return { mutationId: "fake" };
    },
    async deleteByIds(ids) {
      for (const id of ids) vectors.delete(id);
      return { mutationId: "fake" };
    },
    async query(vector, options = {}) {
      queries.push(options);
      let list = [...vectors.values()];
      if (honorFilters) {
        if (options.namespace) list = list.filter((v) => v.namespace === options.namespace);
        for (const [key, value] of Object.entries(options.filter || {})) list = list.filter((v) => v.metadata?.[key] === value);
      }
      const matches = list
        .map((v) => ({ id: v.id, score: cosine(vector, v.values), metadata: options.returnMetadata ? v.metadata : undefined }))
        .sort((a, b) => b.score - a.score)
        .slice(0, options.topK || 5);
      return { matches, count: matches.length };
    },
  };
}

const STOP = new Set(["what", "the", "is", "are", "for", "and", "of", "to", "in", "on", "a", "an", "at", "per", "how", "much", "does", "do", "with"]);
const DIMS = 256;

export function embedText(text) {
  const v = new Array(DIMS).fill(0);
  for (const word of String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    if (word.length < 3 || STOP.has(word)) continue;
    let h = 2166136261;
    for (const ch of word) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
    v[(h >>> 0) % DIMS] += 1;
  }
  return v;
}

export function createFakeAi({ transcript = { text: "", language: "en", duration: 5 }, ocrText = "NO_TEXT" } = {}) {
  const calls = [];
  return {
    calls,
    async run(model, input) {
      calls.push(model);
      if (model.includes("bge")) return { data: input.text.map(embedText), shape: [input.text.length, DIMS] };
      if (model.includes("whisper")) {
        return { text: transcript.text, transcription_info: { language: transcript.language, duration: transcript.duration } };
      }
      const last = input.messages?.at(-1)?.content;
      if (Array.isArray(last)) return { response: ocrText }; // vision / OCR request
      const first = String(last || "").match(/\[1\][^\n]*\nURL: [^\n]*\n([^\n]+)/);
      return { response: first ? `${first[1]} [1]` : "NOT_FOUND" };
    },
  };
}

export function createFakeEnv(options = {}) {
  return {
    DB: createFakeD1(),
    VECTORIZE: createFakeVectorize(options),
    AI: createFakeAi(options),
    SITE_RAG_TOKEN: "test-token",
    MIN_SCORE: options.minScore ?? "0.3",
  };
}
