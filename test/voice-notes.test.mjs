import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeOgg, seedChunk, startHarness, text, voice } from "./support/site-rag-harness.mjs";
import {
  oggOpusDurationSeconds,
  transcribeVoiceNote,
  VOICE_FAILED_REPLY,
  VOICE_TOO_LONG_REPLY,
} from "../netlify/functions/lib/voice-notes.mjs";
import { setAdminSenderMapping } from "../netlify/functions/lib/data.mjs";
import { createQuestionEvent } from "../netlify/functions/lib/admission-analytics.mjs";
import { deleteLeadConversation, deleteQuestionEvent, listQuestionEvents } from "../netlify/functions/lib/admission-store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function cleanup(sender) {
  const hash = crypto.createHash("sha256").update(sender).digest("hex");
  await fs.rm(path.join(ROOT, ".local-data", "senders", `${hash}.json`), { force: true });
  const { userKey } = createQuestionEvent({ collegeCode: "DBIT", phone: sender, question: "", language: "en", answered: true });
  await deleteLeadConversation("DBIT", sender);
  for (const event of await listQuestionEvents("DBIT")) if (event.userKey === userKey) await deleteQuestionEvent("DBIT", event.id);
}

test("reads the length of an Ogg Opus voice note", () => {
  assert.equal(oggOpusDurationSeconds(makeOgg(12.5)), 12.5);
  assert.equal(oggOpusDurationSeconds(makeOgg(75)), 75);
  assert.equal(oggOpusDurationSeconds(Buffer.from("not ogg at all")), null);
});

test("transcribeVoiceNote: too long, failed, empty, ok — and the audio buffer is wiped", async () => {
  let kept;
  const download = (bytes) => async () => {
    kept = bytes;
    return { bytes, mimeType: "audio/ogg" };
  };
  let transcribed = 0;
  const transcribe = (result) => async () => {
    transcribed++;
    if (result instanceof Error) throw result;
    return result;
  };

  const long = await transcribeVoiceNote("id", { download: download(makeOgg(61)), transcribe: transcribe({ text: "x" }) });
  assert.deepEqual([long.ok, long.reason], [false, "too-long"]);
  assert.equal(transcribed, 0, "a too-long note must not be sent for transcription");
  assert.ok(kept.every((b) => b === 0), "audio buffer not wiped");

  const failed = await transcribeVoiceNote("id", { download: download(makeOgg(5)), transcribe: transcribe(new Error("AI down")) });
  assert.deepEqual([failed.ok, failed.reason], [false, "failed"]);
  const empty = await transcribeVoiceNote("id", { download: download(makeOgg(5)), transcribe: transcribe({ text: " . " }) });
  assert.deepEqual([empty.ok, empty.reason], [false, "failed"]);
  const longByWhisper = await transcribeVoiceNote("id", {
    download: download(Buffer.from("m4a bytes")), transcribe: transcribe({ text: "hello", duration: 90 }),
  });
  assert.equal(longByWhisper.reason, "too-long");

  const ok = await transcribeVoiceNote("id", {
    download: download(makeOgg(5)), transcribe: transcribe({ text: "  फीस कितनी है?  ", language: "hi", duration: 5 }),
  });
  assert.deepEqual(ok, { ok: true, text: "फीस कितनी है?", language: "hi", seconds: 5 });
  assert.ok(kept.every((b) => b === 0), "audio buffer not wiped");
});

test("voice note → Whisper → same RAG flow; reply starts with 'You asked:' in the spoken language", async () => {
  const sender = `9188${crypto.randomInt(10_000_000, 99_999_999)}`;
  const harness = await startHarness({
    liveWebsites: { DBIT: ["https://college-a.example/"] },
    transcript: { text: "मुलींच्या वसतिगृहाची फी किती आहे?", language: "mr", duration: 6 },
  });
  try {
    await seedChunk(harness.env, "DBIT", "https://college-a.example/hostel.html", "वसतिगृह",
      "मुलींच्या वसतिगृहाची फी दरवर्षी 90,000 रुपये आहे.");

    // Unmapped number: voice cannot pick a college; ask for the code, transcribe nothing.
    await harness.send(sender, voice());
    assert.match(harness.replies.at(-1), /choose a college by sending its code/);
    assert.equal(harness.workerCalls.filter((c) => c.path === "/transcribe").length, 0);

    await setAdminSenderMapping(sender, "DBIT");
    const before = harness.replies.length;
    await harness.send(sender, voice());
    const reply = harness.replies[before]; // an admission offer may follow the answer
    assert.match(reply, /^You asked: मुलींच्या वसतिगृहाची फी किती आहे\?\n\n/);
    assert.match(reply, /Source: https:\/\/college-a\.example\/hostel\.html/);
    assert.ok(harness.geminiPrompts.at(-1).includes("Answer in Marathi (Devanagari)"), "reply language not passed to the model");
    const search = harness.workerCalls.filter((c) => c.path === "/search").at(-1);
    assert.equal(search.collegeId, "DBIT");

    // Typed messages are unchanged: no "You asked:" line.
    const typedBefore = harness.replies.length;
    await harness.send(sender, text("What is the hostel fee?"));
    assert.ok(harness.replies.slice(typedBefore).length > 0);
    assert.ok(harness.replies.slice(typedBefore).every((r) => !r.startsWith("You asked:")));
  } finally {
    await harness.stop();
    await cleanup(sender);
  }
});

test("voice notes over 60 seconds or that fail get the fixed replies", async () => {
  const sender = `9177${crypto.randomInt(10_000_000, 99_999_999)}`;
  const long = await startHarness({ voiceBytes: makeOgg(75), transcript: { text: "x", language: "en", duration: 75 } });
  try {
    await setAdminSenderMapping(sender, "DBIT");
    await long.send(sender, voice());
    assert.equal(long.replies.at(-1), VOICE_TOO_LONG_REPLY);
    assert.equal(long.workerCalls.filter((c) => c.path === "/transcribe").length, 0);
  } finally {
    await long.stop();
  }
  const failing = await startHarness({ transcript: { text: "", language: "", duration: 3 } });
  try {
    await failing.send(sender, voice());
    assert.equal(failing.replies.at(-1), VOICE_FAILED_REPLY);
    assert.equal(VOICE_FAILED_REPLY, "Sorry, I could not understand. Please type your question.");
  } finally {
    await failing.stop();
    await cleanup(sender);
  }
});
