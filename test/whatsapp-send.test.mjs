import test from "node:test";
import assert from "node:assert/strict";
import {
  runWithWhatsAppPhoneNumberId,
  sendWhatsAppTextMessage,
  setWhatsAppPhoneNumberId,
} from "../netlify/functions/lib/whatsapp-send.mjs";

test("sends replies using each request's selected WhatsApp Phone Number ID", async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.WHATSAPP_TOKEN;
  const sentUrls = [];
  process.env.WHATSAPP_TOKEN = "test-token";
  globalThis.fetch = async (url) => {
    sentUrls.push(String(url));
    return { ok: true };
  };

  try {
    await Promise.all([
      runWithWhatsAppPhoneNumberId("111111", async () => {
        setWhatsAppPhoneNumberId("111112");
        return sendWhatsAppTextMessage("15551234567", "Reply A");
      }),
      runWithWhatsAppPhoneNumberId("222221", () =>
        sendWhatsAppTextMessage("15557654321", "Reply B")),
    ]);

    assert.deepEqual(sentUrls.sort(), [
      "https://graph.facebook.com/v23.0/111112/messages",
      "https://graph.facebook.com/v23.0/222221/messages",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.WHATSAPP_TOKEN;
    else process.env.WHATSAPP_TOKEN = originalToken;
  }
});
