import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import webhook from "../netlify/functions/webhook.mjs";
import { createQuestionEvent } from "../netlify/functions/lib/admission-analytics.mjs";
import {
  deleteLeadConversation,
  deleteQuestionEvent,
  listQuestionEvents,
} from "../netlify/functions/lib/admission-store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("links sender once, reuses selection, switches colleges, and keeps docs separate", async () => {
  const previous = {
    netlifyDev: process.env.NETLIFY_DEV,
    context: process.env.CONTEXT,
    phoneNumberId: process.env.PHONE_NUMBER_ID,
    whatsappToken: process.env.WHATSAPP_TOKEN,
    geminiKey: process.env.GEMINI_API_KEY,
    appSecret: process.env.APP_SECRET,
    driveClientId: process.env.GOOGLE_DRIVE_CLIENT_ID,
    driveClientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET,
    driveRefreshToken: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
  };
  process.env.NETLIFY_DEV = "true";
  process.env.CONTEXT = "dev";
  process.env.PHONE_NUMBER_ID = "test-phone-number-id";
  process.env.WHATSAPP_TOKEN = "test-token";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.GOOGLE_DRIVE_CLIENT_ID = "test-drive-client";
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = "test-drive-secret";
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "test-drive-refresh-token";
  delete process.env.APP_SECRET;

  const sender = `test${Date.now()}${Math.floor(Math.random() * 10000)}`;
  const senderHash = crypto.createHash("sha256").update(sender).digest("hex");
  const senderFile = path.join(ROOT, ".local-data", "senders", `${senderHash}.json`);
  const oldFetch = globalThis.fetch;
  const prompts = [];
  const sentMessages = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("oauth2.googleapis.com/token")) {
      return Response.json({ access_token: "test-drive-access-token" });
    }
    if (String(url).includes("www.googleapis.com/drive/v3/files?")) {
      const requestUrl = new URL(url);
      return Response.json(requestUrl.searchParams.get("q")?.includes("1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO")
        ? {
          files: [{
            id: "dbit-reference",
            name: "DBIT reference.txt",
            mimeType: "text/plain",
            size: "24",
            webViewLink: "https://drive.google.com/file/d/dbit-reference/view",
          }],
        }
        : { files: [] });
    }
    if (String(url).includes("www.googleapis.com/drive/v3/files/dbit-reference")) {
      return new Response("DBIT, Academic Year 2026");
    }
    if (String(url).includes("generativelanguage.googleapis.com")) {
      const request = JSON.parse(options.body);
      prompts.push(request.systemInstruction.parts[0].text);
      return Response.json({
        candidates: [{
          content: {
            parts: [{ text: "Welcome to DBIT! The provided documents mention **B.Tech.** fees.\n- Admissions" }],
          },
        }],
      });
    }
    sentMessages.push(JSON.parse(options.body));
    return new Response("{}", { status: 200 });
  };

  async function send(id, text) {
    const body = {
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: "test-phone-number-id" },
            messages: [{ id, from: sender, type: "text", text: { body: text } }],
          },
        }],
      }],
    };
    const response = await webhook(new Request("http://localhost/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    assert.equal(response.status, 200);
  }

  try {
    await send(`${sender}-1`, "DBIT What are the fees?");
    await send(`${sender}-2`, "What is the annual tuition?");
    await send(`${sender}-3`, "ABC What are the fees?");
    await send(`${sender}-4`, "hi");

    assert.equal(prompts.length, 3);
    assert.match(prompts[0], /DBIT, Academic Year 2026/u);
    assert.match(prompts[0], /Do not mix languages/u);
    assert.match(prompts[0], /Never greet/u);
    assert.match(prompts[0], /Politely decline unrelated questions/u);
    assert.match(prompts[1], /DBIT, Academic Year 2026/u);
    assert.doesNotMatch(prompts[2], /DBIT, Academic Year 2026/u);
    assert.match(prompts[2], /ABC Coaching Institute/u);

    const replies = sentMessages
      .filter((message) => message.type === "text")
      .map((message) => message.text.body);
    const admissionOffers = sentMessages.filter((message) =>
      message.type === "interactive" &&
      message.interactive.action.buttons?.some((button) => button.reply.id === "admission:yes"));
    assert.equal(admissionOffers.length, 3);
    assert.match(replies[0], /^Welcome to Don Bosco Institute of Technology/u);
    assert.doesNotMatch(replies[1], /Welcome to/u);
    assert.doesNotMatch(replies[2], /Welcome to/u);
    assert.match(replies[0], /B\.Tech fees/u);
    assert.match(replies[0], /• Admissions/u);
    assert.doesNotMatch(replies[0], /provided documents|\*\*|B\.Tech\./iu);
    assert.doesNotMatch(replies[3], /Welcome to/u);
    assert.match(replies[3], /What would you like to know/u);
  } finally {
    globalThis.fetch = oldFetch;
    await fs.rm(senderFile, { force: true });
    const userKey = createQuestionEvent({
      collegeCode: "DBIT",
      phone: sender,
      question: "",
      language: "en",
      answered: true,
    }).userKey;
    for (const code of ["DBIT", "ABC"]) {
      await deleteLeadConversation(code, sender);
      for (const event of await listQuestionEvents(code)) {
        if (event.userKey === userKey) await deleteQuestionEvent(code, event.id);
      }
    }
    for (const [key, value] of Object.entries({
      NETLIFY_DEV: previous.netlifyDev,
      CONTEXT: previous.context,
      PHONE_NUMBER_ID: previous.phoneNumberId,
      WHATSAPP_TOKEN: previous.whatsappToken,
      GEMINI_API_KEY: previous.geminiKey,
      APP_SECRET: previous.appSecret,
      GOOGLE_DRIVE_CLIENT_ID: previous.driveClientId,
      GOOGLE_DRIVE_CLIENT_SECRET: previous.driveClientSecret,
      GOOGLE_DRIVE_REFRESH_TOKEN: previous.driveRefreshToken,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("answers a photo a non-staff user sends, using the college docs, without storing it", async () => {
  const keys = ["NETLIFY_DEV", "CONTEXT", "PHONE_NUMBER_ID", "WHATSAPP_TOKEN", "GEMINI_API_KEY", "APP_SECRET",
    "GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET", "GOOGLE_DRIVE_REFRESH_TOKEN"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    NETLIFY_DEV: "true",
    CONTEXT: "dev",
    PHONE_NUMBER_ID: "test-phone-number-id",
    WHATSAPP_TOKEN: "test-token",
    GEMINI_API_KEY: "test-gemini-key",
    GOOGLE_DRIVE_CLIENT_ID: "test-drive-client",
    GOOGLE_DRIVE_CLIENT_SECRET: "test-drive-secret",
    GOOGLE_DRIVE_REFRESH_TOKEN: "test-drive-refresh-token",
  });
  delete process.env.APP_SECRET;

  const sender = `photo${Date.now()}${Math.floor(Math.random() * 10000)}`;
  const senderHash = crypto.createHash("sha256").update(sender).digest("hex");
  const senderFile = path.join(ROOT, ".local-data", "senders", `${senderHash}.json`);
  const photoBytes = Buffer.from("fake-jpeg-bytes");
  const oldFetch = globalThis.fetch;
  const geminiRequests = [];
  const replies = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "drive-token" });
    if (target.includes("www.googleapis.com/drive/v3/files")) return Response.json({ files: [] });
    if (target.startsWith("https://graph.facebook.com/") && target.endsWith("/photo-media-id")) {
      return Response.json({ url: "https://lookaside.fbsbx.com/photo", mime_type: "image/jpeg", file_size: photoBytes.length });
    }
    if (target.startsWith("https://lookaside.fbsbx.com/")) return new Response(photoBytes);
    if (target.includes("generativelanguage.googleapis.com")) {
      geminiRequests.push(JSON.parse(options.body));
      return Response.json({ candidates: [{ content: { parts: [{ text: "The notice says exams start on 5 January." }] } }] });
    }
    const body = JSON.parse(options.body);
    if (body.type === "text") replies.push(body.text.body);
    return new Response("{}", { status: 200 });
  };

  async function send(id, message) {
    const response = await webhook(new Request("http://localhost/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        entry: [{ changes: [{ value: {
          metadata: { phone_number_id: "test-phone-number-id" },
          messages: [{ id, from: sender, ...message }],
        } }] }],
      }),
    }));
    assert.equal(response.status, 200);
  }
  const photo = (caption) => ({ type: "image", image: { id: "photo-media-id", mime_type: "image/jpeg", caption } });

  try {
    // No college chosen yet: ask for the code and don't call Gemini.
    await send(`${sender}-1`, photo(""));
    assert.equal(geminiRequests.length, 0);
    assert.match(replies.at(-1), /choose a college.*send the photo again/su);

    await send(`${sender}-2`, { type: "text", text: { body: "DBIT" } });

    // Photo with a caption question: the photo goes to Gemini with the college docs.
    await send(`${sender}-3`, photo("When do exams start?"));
    assert.equal(geminiRequests.length, 1);
    const request = geminiRequests[0];
    assert.match(request.systemInstruction.parts[0].text, /the user attached a photo or PDF/u);
    const parts = request.contents[0].parts;
    const image = parts.find((part) => part.inlineData);
    assert.equal(image.inlineData.mimeType, "image/jpeg");
    assert.equal(image.inlineData.data, photoBytes.toString("base64"));
    assert.ok(parts.some((part) => /USER ATTACHMENT/u.test(part.text || "")));
    assert.ok(parts.some((part) => /When do exams start\?/u.test(part.text || "")));
    assert.match(replies.at(-1), /exams start on 5 January/u);

    // Photo without a caption gets a default "explain this" question.
    await send(`${sender}-4`, photo(""));
    assert.equal(geminiRequests.length, 2);
    assert.ok(geminiRequests[1].contents[0].parts.some((part) => /What does this document say/u.test(part.text || "")));

    // Unsupported file types are refused without calling Gemini.
    await send(`${sender}-5`, { type: "document", document: { id: "zip-id", mime_type: "application/zip" } });
    assert.equal(geminiRequests.length, 2);
    assert.match(replies.at(-1), /couldn't read that file/u);
  } finally {
    globalThis.fetch = oldFetch;
    await fs.rm(senderFile, { force: true });
    const userKey = createQuestionEvent({ collegeCode: "DBIT", phone: sender, question: "", language: "en", answered: true }).userKey;
    await deleteLeadConversation("DBIT", sender);
    for (const event of await listQuestionEvents("DBIT")) {
      if (event.userKey === userKey) await deleteQuestionEvent("DBIT", event.id);
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
