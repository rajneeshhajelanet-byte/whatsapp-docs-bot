// WhatsApp Cloud API webhook — institute-specific docs-based Q&A bot.

import crypto from "node:crypto";
import {
  getInstituteRegistry,
  getSenderInstitute,
  setSenderInstitute,
} from "./lib/data.mjs";
import { askGemini } from "./lib/gemini.mjs";
import { resolveInstituteSelection } from "./lib/institute-routing.mjs";
import { handleAccreditationWhatsApp } from "./lib/whatsapp-evidence.mjs";
import { flowUserFor, NOT_STAFF_FILE_REPLY, resolveStaffSender } from "./lib/staff-members.mjs";
import { noteInboundMessage } from "./lib/accreditation-review.mjs";
import {
  admissionOfferPrompt,
  beginAdmissionLead,
  createQuestionEvent,
  handleAdmissionLeadMessage,
  hasAdmissionIntent,
  isUnansweredReply,
} from "./lib/admission-analytics.mjs";
import { saveQuestionEvent } from "./lib/admission-store.mjs";
import {
  getWhatsAppPhoneNumberId,
  runWithWhatsAppPhoneNumberId,
  sendWhatsAppTextMessage,
  setWhatsAppPhoneNumberId,
} from "./lib/whatsapp-send.mjs";
import { handleCertificateMessage } from "./lib/certificate-requests.mjs";
import { handlePlacementMessage } from "./lib/placements.mjs";
import {
  detectReplyLanguage,
  followUpHelp,
  firstConversationIntro,
  isGreetingOnly,
  removeLeadingGreeting,
} from "./lib/whatsapp-format.mjs";
import {
  transcribeVoiceNote,
  VOICE_FAILED_REPLY,
  VOICE_TOO_LONG_REPLY,
  voiceReplyLanguage,
} from "./lib/voice-notes.mjs";

const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v23.0";

async function sendWhatsAppText(to, body) {
  return sendWhatsAppTextMessage(to, body);
}

async function sendWhatsAppInteractive(to, prompt) {
  const phoneNumberId = getWhatsAppPhoneNumberId();
  const token = process.env.WHATSAPP_TOKEN;
  if (!phoneNumberId || !token) throw new Error("WhatsApp credentials are not configured");
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`;
  const options = prompt.interactive.options;
  const interactive = prompt.interactive.type === "list"
    ? {
      type: "list",
      body: { text: prompt.text.slice(0, 1024) },
      action: {
        button: (prompt.interactive.buttonTitle || "Choose an option").slice(0, 20),
        sections: [{
          title: (prompt.interactive.sectionTitle || "Options").slice(0, 24),
          rows: options.slice(0, 10).map(({ id, title }) => ({ id, title: title.slice(0, 24) })),
        }],
      },
    }
    : {
      type: "button",
      body: { text: prompt.text.slice(0, 1024) },
      action: {
        buttons: options.slice(0, 3).map(({ id, title }) => ({
          type: "reply",
          reply: { id, title: title.slice(0, 20) },
        })),
      },
    };
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "interactive", interactive }),
  });
  if (!response.ok) {
    console.error("WhatsApp interactive send error", response.status, await response.text());
    return false;
  }
  return true;
}

async function sendAdmissionPrompt(to, prompt) {
  if (prompt?.interactive) return sendWhatsAppInteractive(to, prompt);
  return sendWhatsAppText(to, prompt?.text || "");
}

function inboundMessageText(message) {
  if (message.type === "text") return { text: message.text?.body?.trim() || "", replyId: "" };
  const button = message.interactive?.button_reply;
  const list = message.interactive?.list_reply;
  if (button) return { text: button.title || "", replyId: button.id || "" };
  if (list) return { text: list.title || "", replyId: list.id || "" };
  return { text: "", replyId: "" };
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
const FALLBACK_REPLIES = {
  en: "I couldn't prepare an answer right now. Please contact the college office.",
  hi: "अभी जवाब तैयार नहीं हो पाया। कृपया कॉलेज कार्यालय से संपर्क करें।",
  hinglish: "Abhi jawab nahi mil paya. Kripya college office se contact karein.",
  mr: "आत्ता उत्तर तयार करता आले नाही. कृपया कॉलेज कार्यालयाशी संपर्क साधा.",
};

// Files from numbers that are not active staff are never downloaded or stored.
function attachmentFromMessage(message) {
  if (!["image", "document"].includes(message.type)) return null;
  const media = message.type === "image" ? message.image : message.document;
  return {
    id: media?.id || "",
    mimeType: String(media?.mime_type || "").split(";")[0].toLowerCase(),
    caption: String(media?.caption || "").trim(),
  };
}

function maskedPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits ? `***${digits.slice(-4)}` : "unknown";
}

function askCodeReply(codes, language) {
  const codeList = codes.join(", ");
  if (language === "hi") return `कृपया अपना कॉलेज चुनने के लिए उसका कोड भेजें: ${codeList}।`;
  if (language === "hinglish") return `Apna college choose karne ke liye uska code bhejein: ${codeList}.`;
  return `Please choose a college by sending its code: ${codeList}.`;
}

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
  const inboundPhoneNumberId = value?.metadata?.phone_number_id;
  return runWithWhatsAppPhoneNumberId(inboundPhoneNumberId, async () => {
  for (const status of value?.statuses || []) {
    if (status.status === "failed") {
      console.error("WhatsApp delivery failed", maskedPhone(status.recipient_id), JSON.stringify(status.errors));
    } else {
      console.log("WhatsApp status", status.status, maskedPhone(status.recipient_id));
    }
  }

  const message = value?.messages?.[0];
  if (message) console.log("Incoming message", maskedPhone(message.from), message.type);
  if (!message) return new Response("OK", { status: 200 });
  if (message.id && seenMessageIds.has(message.id)) return new Response("OK", { status: 200 });
  if (message.id) {
    seenMessageIds.add(message.id);
    if (seenMessageIds.size > 500) seenMessageIds.clear();
  }

  try {
    const from = message.from;
    if (!from) return new Response("OK", { status: 200 });

    const attachment = attachmentFromMessage(message);
    const registry = await getInstituteRegistry();
    const institutes = Object.fromEntries(
      registry.colleges.map((college) => [college.code, college.name]),
    );
    // College comes only from server-side mappings (admin mapping, business number, stored link).
    const senderSelection = await getSenderInstitute(from);
    const phoneMappedCode = inboundPhoneNumberId
      ? registry.phoneNumberIds[inboundPhoneNumberId]
      : null;

    // Accreditation access comes only from the active staff_members list, matched on the sender
    // number in the WhatsApp payload (`from`), never on anything typed in the message.
    const staffMember = await resolveStaffSender(from, {
      businessCollege: phoneMappedCode || null,
      mappedCollege: senderSelection?.code || null,
    }).catch((error) => {
      console.error("Staff lookup failed", error.message);
      return null;
    });
    if (staffMember) {
      await noteInboundMessage(from).catch(() => {});
      try {
        const handled = await handleAccreditationWhatsApp(message, flowUserFor(staffMember), from, (text) => sendWhatsAppText(from, text));
        if (handled) return new Response("OK", { status: 200 });
      } catch (error) {
        console.error("Accreditation WhatsApp flow failed", maskedPhone(from), error.message);
        await sendWhatsAppText(from, "Sorry, something went wrong and I could not finish that. Please send it again, or contact the college admin.");
        return new Response("OK", { status: 200 });
      }
    }
    if (attachment || !["text", "interactive", "button", "audio"].includes(message.type)) {
      // Everyone else is Q&A only: the file is not downloaded and nothing is saved.
      await sendWhatsAppText(from, message.type === "image" || message.type === "document" || message.type === "video" || message.type === "sticker"
        ? NOT_STAFF_FILE_REPLY
        : "Please type your question as a text message, or send a voice note.");
      return new Response("OK", { status: 200 });
    }

    let voice = null;
    if (message.type === "audio") {
      // A voice note cannot link a number to a college; the number must already be mapped.
      const mapped = resolveInstituteSelection("", institutes, senderSelection, phoneMappedCode, { allowLinking: false });
      if (!mapped) {
        await sendWhatsAppText(from, askCodeReply(Object.keys(institutes), "en"));
        return new Response("OK", { status: 200 });
      }
      const result = message.audio?.id
        ? await transcribeVoiceNote(message.audio.id)
        : { ok: false, reason: "failed" };
      if (!result.ok) {
        await sendWhatsAppText(from, result.reason === "too-long" ? VOICE_TOO_LONG_REPLY : VOICE_FAILED_REPLY);
        return new Response("OK", { status: 200 });
      }
      console.log("Voice note transcribed", maskedPhone(from), result.language || "unknown", JSON.stringify(result.text));
      voice = { text: result.text, language: voiceReplyLanguage(result.language, result.text, detectReplyLanguage) };
    }

    const inbound = voice
      ? { text: voice.text, replyId: "" }
      : inboundMessageText(message);
    if (!inbound.text) {
      const selectedCode = resolveInstituteSelection("", institutes, senderSelection, phoneMappedCode)?.code;
      const reply = selectedCode
        ? "Please type your question as a text message, or send a voice note."
        : askCodeReply(Object.keys(institutes), "en");
      await sendWhatsAppText(from, reply);
      return new Response("OK", { status: 200 });
    }

    const question = inbound.text;
    const selection = resolveInstituteSelection(
      question,
      institutes,
      senderSelection,
      phoneMappedCode,
      { allowLinking: !voice },
    );
    if (!selection) {
      const askCode = askCodeReply(Object.keys(institutes), detectReplyLanguage(question));
      await sendWhatsAppText(from, askCode);
      return new Response("OK", { status: 200 });
    }
    if (selection.blockedCode) {
      await sendWhatsAppText(
        from,
        `This number is linked to ${institutes[selection.code]}, so answers come only from that college's information. To change it, please contact the college admin.`,
      );
      return new Response("OK", { status: 200 });
    }

    const enteredCodeOnly = new RegExp(`^${selection.code}$`, "i").test(question);
    const selectionSource = selection.linked || !senderSelection
      ? (enteredCodeOnly ? "QR" : "direct")
      : senderSelection.source || "direct";
    if (selection.linked || (senderSelection?.code !== selection.code && senderSelection?.source !== "admin")) {
      await setSenderInstitute(from, selection.code, {
        welcomed: Boolean(senderSelection?.welcomed),
        source: selectionSource,
      });
    }
    // Voice replies start with what the bot heard, on the first message sent back.
    let pendingPrefix = voice ? `You asked: ${voice.text}\n\n` : "";
    const say = (body) => {
      const text = `${pendingPrefix}${body}`;
      pendingPrefix = "";
      return sendWhatsAppText(from, text);
    };
    const sayPrompt = (prompt) => {
      if (!pendingPrefix) return sendAdmissionPrompt(from, prompt);
      const withPrefix = { ...prompt, text: `${pendingPrefix}${prompt?.text || ""}` };
      pendingPrefix = "";
      return sendAdmissionPrompt(from, withPrefix);
    };
    const replyLanguage = voice?.language || detectReplyLanguage(selection.question || question);
    const college = registry.colleges.find((item) => item.code === selection.code);
    setWhatsAppPhoneNumberId(college.whatsappPhoneNumberId || process.env.PHONE_NUMBER_ID);
    const instituteName = college.name;

    const placementReply = await handlePlacementMessage({
      collegeCode: selection.code,
      phone: from,
      text: question,
      replyId: inbound.replyId,
      enabled: college.placementsEnabled === true,
      certificateEnabled: college.certificateRequestsEnabled === true,
      scholarshipsEnabled: college.scholarshipsEnabled === true,
      language: replyLanguage,
    });
    if (placementReply) {
      await sayPrompt(placementReply);
      return new Response("OK", { status: 200 });
    }

    const certificateReply = await handleCertificateMessage({
      collegeCode: selection.code,
      phone: from,
      text: question,
      replyId: inbound.replyId,
      enabled: college.certificateRequestsEnabled === true,
      scholarshipsEnabled: college.scholarshipsEnabled === true,
      language: replyLanguage,
    });
    if (certificateReply) {
      await sayPrompt(certificateReply);
      return new Response("OK", { status: 200 });
    }

    const leadReply = await handleAdmissionLeadMessage({
      collegeCode: selection.code,
      phone: from,
      text: selection.question || question,
      replyId: inbound.replyId,
      branches: college.branches || [],
    });
    if (leadReply) {
      await sayPrompt(leadReply);
      return new Response("OK", { status: 200 });
    }
    const language = replyLanguage;
    const greetingOnly = isGreetingOnly(selection.question || question);
    const intro = senderSelection?.welcomed
      ? ""
      : firstConversationIntro(instituteName, language);
    if (greetingOnly) {
      const reply = intro || followUpHelp(language);
      const delivered = await say(reply);
      if (delivered && intro) {
        await setSenderInstitute(from, selection.code, { welcomed: true });
      }
      return new Response("OK", { status: 200 });
    }
    if (!selection.question) {
      const delivered = await say(intro || `You are chatting with ${instituteName}. Ask your question.`);
      if (delivered && intro) {
        await setSenderInstitute(from, selection.code, { welcomed: true });
      }
      return new Response("OK", { status: 200 });
    }

    let answer = null;
    try {
      answer = await askGemini(
        selection.question,
        instituteName,
        selection.code,
        college.knowledgeSource,
        registry.liveWebsiteSources?.[selection.code]?.urls || [],
        registry.googleDriveSources?.[selection.code] || null,
        null,
        { replyLanguage: voice ? voice.language : null },
      );
    } catch (error) {
      console.error("Gemini request failed", maskedPhone(from), error.message);
    }
    const cleanAnswer = removeLeadingGreeting(answer || FALLBACK_REPLIES[language]);
    const reply = [intro, cleanAnswer]
      .filter(Boolean)
      .join("\n\n");
    const answered = !isUnansweredReply(answer);
      try {
        await saveQuestionEvent(createQuestionEvent({
          collegeCode: selection.code,
          phone: from,
          question: voice ? `[voice] ${selection.question}` : selection.question,
          language,
          answered,
        }));
      } catch (error) {
        console.error("Question analytics save failed", maskedPhone(from), error.message);
      }
    const delivered = await say(reply);
    if (delivered && intro) {
      await setSenderInstitute(from, selection.code, { welcomed: true });
    }
    if (delivered && hasAdmissionIntent(selection.question)) {
      const lead = await beginAdmissionLead({
        collegeCode: selection.code,
        phone: from,
        source: selectionSource,
        firstQuestion: selection.question,
        language,
      });
      if (lead.kind === "offer") {
        await sayPrompt(admissionOfferPrompt(language));
      }
    }
  } catch (error) {
    console.error("Webhook handler error", error);
  }

  return new Response("OK", { status: 200 });
  });
};

export const config = { path: "/webhook" };
