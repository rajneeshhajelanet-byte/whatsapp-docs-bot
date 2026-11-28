// WhatsApp Cloud API webhook — institute-specific docs-based Q&A bot.

import crypto from "node:crypto";
import {
  getInstitutes,
  getSenderInstitute,
  setSenderInstitute,
} from "./lib/data.mjs";
import { askGemini } from "./lib/gemini.mjs";
import { resolveInstituteSelection } from "./lib/institute-routing.mjs";

const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v23.0";
const WA_MAX_CHARS = 4000;

async function sendWhatsAppText(to, body) {
  const phoneNumberId = process.env.PHONE_NUMBER_ID;
  const token = process.env.WHATSAPP_TOKEN;
  if (!phoneNumberId || !token) throw new Error("WhatsApp credentials are not configured");

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { preview_url: false, body: body.slice(0, WA_MAX_CHARS) },
    }),
  });
  if (!response.ok) console.error("WhatsApp send error", response.status, await response.text());
}

function isValidSignature(rawBody, signatureHeader) {
  const secret = process.env.APP_SECRET;
  if (!secret) return true;
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const given = signatureHeader.slice(7);
  return given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

const seenMessageIds = new Set();
const ASK_CODE_REPLY = "Please send your institute code first (for example: ABC). You can find it on your institute's chat page.";
const NON_TEXT_REPLY = "Please send your institute code first, then type your question as a text message.";
const FALLBACK_REPLY = "Sorry, I could not answer right now. Please contact the institute office.";

export default async (request) => {
  const url = new URL(request.url);

  if (request.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && token && token === process.env.VERIFY_TOKEN) {
      return new Response(challenge, { status: 200 });
    }
    return new Response("Forbidden", { status: 403 });
  }

  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  const rawBody = await request.text();
  if (!isValidSignature(rawBody, request.headers.get("x-hub-signature-256"))) {
    return new Response("Invalid signature", { status: 401 });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  const value = payload?.entry?.[0]?.changes?.[0]?.value;
  for (const status of value?.statuses || []) {
    if (status.status === "failed") {
      console.error("WhatsApp delivery failed", status.recipient_id, JSON.stringify(status.errors));
    } else {
      console.log("WhatsApp status", status.status, status.recipient_id);
    }
  }

  const message = value?.messages?.[0];
  if (message) console.log("Incoming message", message.from, message.type);
  if (!message) return new Response("OK", { status: 200 });
  if (message.id && seenMessageIds.has(message.id)) return new Response("OK", { status: 200 });
  if (message.id) {
    seenMessageIds.add(message.id);
    if (seenMessageIds.size > 500) seenMessageIds.clear();
  }

  try {
    const from = message.from;
    if (!from) return new Response("OK", { status: 200 });

    const institutes = await getInstitutes();
    const senderSelection = await getSenderInstitute(from);
    const currentCode = senderSelection?.code;
    if (message.type !== "text" || !message.text?.body?.trim()) {
      await sendWhatsAppText(from, currentCode ? NON_TEXT_REPLY : ASK_CODE_REPLY);
      return new Response("OK", { status: 200 });
    }

    const selection = resolveInstituteSelection(message.text.body, institutes, currentCode);
    if (!selection) {
      await sendWhatsAppText(from, ASK_CODE_REPLY);
      return new Response("OK", { status: 200 });
    }

    await setSenderInstitute(from, selection.code);
    const instituteName = institutes[selection.code];
    if (!selection.question) {
      await sendWhatsAppText(from, `Connected to ${instituteName}. What would you like to know?`);
      return new Response("OK", { status: 200 });
    }

    const answer = await askGemini(selection.question, instituteName, selection.code);
    await sendWhatsAppText(from, answer || FALLBACK_REPLY);
  } catch (error) {
    console.error("Webhook handler error", error);
  }

  return new Response("OK", { status: 200 });
};

export const config = { path: "/webhook" };
