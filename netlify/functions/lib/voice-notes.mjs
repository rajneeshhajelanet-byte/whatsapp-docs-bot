// WhatsApp voice notes -> text. Audio is held in memory only for the transcription call,
// then zeroed and dropped. Nothing is written to disk or blob storage; only the text is logged.

import { transcribeAudio } from "./site-rag.mjs";

const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v23.0";
const MAX_AUDIO_BYTES = 16 * 1024 * 1024; // WhatsApp's own audio limit
export const MAX_VOICE_SECONDS = 60;
const AUDIO_TYPES = new Set(["audio/ogg", "audio/opus", "audio/mpeg", "audio/mp4", "audio/aac", "audio/amr", "audio/webm"]);

export const VOICE_TOO_LONG_REPLY = `Your voice note is longer than ${MAX_VOICE_SECONDS} seconds. Please send a shorter one (under ${MAX_VOICE_SECONDS} seconds), or type your question.`;
export const VOICE_FAILED_REPLY = "Sorry, I could not understand. Please type your question.";

/**
 * Length of an Ogg Opus file in seconds, from the last page's granule position (48 kHz clock)
 * minus the pre-skip in OpusHead. null if the bytes are not Ogg Opus.
 */
export function oggOpusDurationSeconds(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length < 27 || buf.toString("latin1", 0, 4) !== "OggS") return null;
  const head = buf.indexOf("OpusHead");
  if (head < 0 || head + 12 > buf.length) return null;
  const preSkip = buf.readUInt16LE(head + 10);
  for (let i = buf.lastIndexOf("OggS"); i >= 0; i = i > 0 ? buf.lastIndexOf("OggS", i - 1) : -1) {
    if (i + 14 > buf.length || buf[i + 4] !== 0) continue; // stream structure version must be 0
    const granule = buf.readBigInt64LE(i + 6);
    if (granule > 0n) return Math.max(0, Number(granule) - preSkip) / 48_000;
  }
  return null;
}

async function readLimited(response, maxBytes) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Error("Voice note is too large.");
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Voice note is too large.");
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

export async function downloadWhatsAppAudio(mediaId) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) throw new Error("WhatsApp media credentials are not configured.");
  const metaResponse = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(mediaId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!metaResponse.ok) throw new Error(`WhatsApp media metadata request failed (${metaResponse.status}).`);
  const meta = await metaResponse.json();
  const mimeType = String(meta.mime_type || "").split(";")[0].trim().toLowerCase();
  if (!AUDIO_TYPES.has(mimeType)) throw new Error(`Unsupported audio type ${mimeType || "unknown"}.`);
  if (Number(meta.file_size) > MAX_AUDIO_BYTES) throw new Error("Voice note is too large.");
  const downloadUrl = new URL(meta.url);
  if (downloadUrl.protocol !== "https:" ||
    !(downloadUrl.hostname === "lookaside.fbsbx.com" || downloadUrl.hostname.endsWith(".fbcdn.net"))) {
    throw new Error("WhatsApp returned an untrusted media download URL.");
  }
  const mediaResponse = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!mediaResponse.ok) throw new Error(`WhatsApp media download failed (${mediaResponse.status}).`);
  return { bytes: await readLimited(mediaResponse, MAX_AUDIO_BYTES), mimeType };
}

/** Reply language for a transcript: Whisper's language code, refined by script/romanized Hindi. */
export function voiceReplyLanguage(whisperLanguage, text, detectReplyLanguage) {
  if (whisperLanguage === "mr") return "mr";
  return detectReplyLanguage(text);
}

/**
 * Download + transcribe one voice note.
 * Returns { ok: true, text, language, seconds } or { ok: false, reason: "too-long" | "failed" }.
 */
export async function transcribeVoiceNote(mediaId, { download = downloadWhatsAppAudio, transcribe = transcribeAudio } = {}) {
  let bytes = null;
  try {
    ({ bytes } = await download(mediaId));
    const seconds = oggOpusDurationSeconds(bytes);
    if (seconds !== null && seconds > MAX_VOICE_SECONDS) return { ok: false, reason: "too-long", seconds };
    const result = await transcribe(bytes);
    if (Number(result.duration) > MAX_VOICE_SECONDS) return { ok: false, reason: "too-long", seconds: result.duration };
    const text = String(result.text || "").replace(/\s+/g, " ").trim();
    if (text.replace(/[^\p{L}\p{N}]/gu, "").length < 2) return { ok: false, reason: "failed" };
    return { ok: true, text, language: String(result.language || ""), seconds: seconds ?? (Number(result.duration) || null) };
  } catch (error) {
    console.error("Voice note transcription failed", error.message);
    return { ok: false, reason: "failed" };
  } finally {
    bytes?.fill(0); // drop the audio: zero the buffer; it is never written anywhere
    bytes = null;
  }
}
