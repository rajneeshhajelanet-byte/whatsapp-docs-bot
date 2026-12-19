// End-to-end harness: the real webhook + the real site-rag Worker code (in-process, with in-memory
// D1 / Vectorize / Workers AI), WhatsApp Graph API and Gemini mocked at the fetch layer.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeEnv, registerCloudflareStub } from "../../site-rag/test/support/fake-env.mjs";

registerCloudflareStub();
const { default: worker } = await import("../../site-rag/src/index.mjs");
const { embed } = await import("../../site-rag/src/ai.mjs");
const { embeddingInput, forCollege } = await import("../../site-rag/src/store.mjs");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const INSTITUTES_FILE = path.join(ROOT, "institutes.json");
export const SITE_RAG_URL = "https://site-rag.test/";

/** Seed one website chunk for a college through the Worker's own store. */
export async function seedChunk(env, collegeId, url, title, text) {
  const store = forCollege(env, collegeId);
  const vectors = await embed(env, [embeddingInput(title, text)]);
  const page = { id: await store.pageIdFor(url), url, title, type: "html", contentHash: `h-${url}`, fetchedAt: new Date().toISOString() };
  await store.savePage(page, [text], vectors, { runId: "seed" });
}

/** 8-bit Ogg Opus skeleton whose last page says `seconds` long (enough for the duration parser). */
export function makeOgg(seconds) {
  const page = (granule, payload) => {
    const header = Buffer.alloc(27);
    header.write("OggS", 0, "latin1");
    header[4] = 0;
    header.writeBigInt64LE(BigInt(granule), 6);
    header[26] = 1;
    return Buffer.concat([header, Buffer.from([payload.length]), payload]);
  };
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(312, 10);
  return Buffer.concat([page(0, head), page(Math.round(seconds * 48_000) + 312, Buffer.from("audio"))]);
}

/**
 * Installs env vars + a fetch mock. Returns helpers to send WhatsApp messages and read replies.
 * Gemini is mocked to echo every "Source:" it was given, so any foreign chunk that reached the
 * prompt would show up in the reply.
 */
export async function startHarness({ liveWebsites, transcript, voiceBytes = makeOgg(4) } = {}) {
  const env = createFakeEnv({ transcript, minScore: "0.3" });
  const keys = ["NETLIFY_DEV", "CONTEXT", "PHONE_NUMBER_ID", "WHATSAPP_TOKEN", "GEMINI_API_KEY", "APP_SECRET",
    "GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET", "GOOGLE_DRIVE_REFRESH_TOKEN", "SITE_RAG_URL", "SITE_RAG_TOKEN",
    "RAG_INDEX_URL", "RAG_INDEX_TOKEN"];
  const previousEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    NETLIFY_DEV: "true",
    CONTEXT: "dev",
    PHONE_NUMBER_ID: "test-phone-number-id",
    WHATSAPP_TOKEN: "test-token",
    GEMINI_API_KEY: "test-gemini-key",
    GOOGLE_DRIVE_CLIENT_ID: "test-drive-client",
    GOOGLE_DRIVE_CLIENT_SECRET: "test-drive-secret",
    GOOGLE_DRIVE_REFRESH_TOKEN: "test-drive-refresh-token",
    SITE_RAG_URL,
    SITE_RAG_TOKEN: "test-token",
  });
  for (const key of ["APP_SECRET", "RAG_INDEX_URL", "RAG_INDEX_TOKEN"]) delete process.env[key];

  // The registry under test is a temporary copy; the committed institutes.json is never written.
  const registry = JSON.parse(await fs.readFile(INSTITUTES_FILE, "utf8"));
  registry.liveWebsiteSources = Object.fromEntries(Object.entries(liveWebsites || {})
    .map(([code, urls]) => [code, { urls, permissionConfirmed: true }]));
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "site-rag-test-"));
  const tempRegistry = path.join(tempDir, "institutes.json");
  await fs.writeFile(tempRegistry, `${JSON.stringify(registry, null, 2)}\n`);
  const previousRegistryPath = process.env.INSTITUTES_FILE;
  process.env.INSTITUTES_FILE = tempRegistry;

  const replies = [];
  const workerCalls = [];
  const geminiPrompts = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.startsWith(SITE_RAG_URL)) {
      const body = options.body && !(options.body instanceof Uint8Array) && typeof options.body === "string" ? JSON.parse(options.body) : null;
      workerCalls.push({ path: new URL(url).pathname, collegeId: body?.collegeId ?? null });
      return worker.fetch(new Request(url, options), env);
    }
    if (url.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "drive-token" });
    if (url.includes("www.googleapis.com/drive/v3/files")) return Response.json({ files: [] });
    if (url.startsWith("https://graph.facebook.com/") && url.endsWith("/voice-media-id")) {
      return Response.json({ url: "https://lookaside.fbsbx.com/voice", mime_type: "audio/ogg; codecs=opus", file_size: voiceBytes.length });
    }
    if (url.startsWith("https://lookaside.fbsbx.com/voice")) return new Response(voiceBytes);
    if (url.includes("generativelanguage.googleapis.com")) {
      const request = JSON.parse(options.body);
      const prompt = request.systemInstruction.parts[0].text;
      geminiPrompts.push(prompt);
      const sources = [...new Set([...prompt.matchAll(/^Source: (\S+)/gm)].map((m) => m[1]))];
      return Response.json({ candidates: [{ content: { parts: [{ text: `Here is what I found.\n${sources.map((s) => `Source: ${s}`).join("\n")}` }] } }] });
    }
    if (url.startsWith("https://graph.facebook.com/")) {
      const body = JSON.parse(options.body);
      if (body.type === "text") replies.push(body.text.body);
      if (body.type === "interactive") replies.push(body.interactive.body.text);
      return new Response("{}", { status: 200 });
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  };

  const { default: webhook } = await import("../../netlify/functions/webhook.mjs");
  let n = 0;
  async function send(from, message) {
    n += 1;
    const response = await webhook(new Request("http://localhost/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        entry: [{ changes: [{ value: {
          metadata: { phone_number_id: "test-phone-number-id" },
          messages: [{ id: `${from}-${Date.now()}-${n}`, from, ...message }],
        } }] }],
      }),
    }));
    if (response.status !== 200) throw new Error(`webhook returned ${response.status}`);
  }

  async function stop() {
    globalThis.fetch = oldFetch;
    if (previousRegistryPath === undefined) delete process.env.INSTITUTES_FILE;
    else process.env.INSTITUTES_FILE = previousRegistryPath;
    await fs.rm(tempDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  return { env, send, replies, workerCalls, geminiPrompts, stop };
}

export const text = (body) => ({ type: "text", text: { body } });
export const voice = () => ({ type: "audio", audio: { id: "voice-media-id", mime_type: "audio/ogg; codecs=opus", voice: true } });
