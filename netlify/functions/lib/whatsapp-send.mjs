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
