import { AsyncLocalStorage } from "node:async_hooks";
import { formatWhatsAppText } from "./whatsapp-format.mjs";

const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v23.0";
const WA_MAX_CHARS = 4000;
const phoneNumberContext = new AsyncLocalStorage();

export function runWithWhatsAppPhoneNumberId(phoneNumberId, callback) {
  return phoneNumberContext.run({ phoneNumberId }, callback);
}

export function setWhatsAppPhoneNumberId(phoneNumberId) {
  const context = phoneNumberContext.getStore();
  if (context) context.phoneNumberId = phoneNumberId;
}

export function getWhatsAppPhoneNumberId() {
  return phoneNumberContext.getStore()?.phoneNumberId || process.env.PHONE_NUMBER_ID;
}

function maskedPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits ? `***${digits.slice(-4)}` : "unknown";
}

export async function sendWhatsAppTextMessage(to, body) {
  const phoneNumberId = getWhatsAppPhoneNumberId();
  const token = process.env.WHATSAPP_TOKEN;
  if (!phoneNumberId || !token) throw new Error("WhatsApp credentials are not configured");
  const response = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "text",
        text: { preview_url: false, body: formatWhatsAppText(body).slice(0, WA_MAX_CHARS) },
      }),
    },
  );
  if (!response.ok) {
    console.error("WhatsApp send error", response.status, maskedPhone(to), await response.text());
    return false;
  }
  return true;
}

/**
 * Send an approved WhatsApp template (needed outside the 24-hour customer-service window).
 * params fill {{1}}, {{2}}, ... of the template body, in order.
 */
export async function sendWhatsAppTemplate(to, name, params = [], languageCode = process.env.WA_TEMPLATE_LANGUAGE || "en") {
  const phoneNumberId = getWhatsAppPhoneNumberId();
  const token = process.env.WHATSAPP_TOKEN;
  if (!phoneNumberId || !token) throw new Error("WhatsApp credentials are not configured");
  const response = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "template",
        template: {
          name,
          language: { code: languageCode },
          components: params.length
            ? [{ type: "body", parameters: params.map((value) => ({ type: "text", text: String(value).replace(/\s+/g, " ").slice(0, 1000) })) }]
            : [],
        },
      }),
    },
  );
  if (!response.ok) {
    console.error("WhatsApp template send error", response.status, maskedPhone(to), name, await response.text());
    return false;
  }
  return true;
}
