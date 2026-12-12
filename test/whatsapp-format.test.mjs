import test from "node:test";
import assert from "node:assert/strict";
import {
  detectReplyLanguage,
  followUpHelp,
  firstConversationIntro,
  formatWhatsAppText,
  isGreetingOnly,
  removeLeadingGreeting,
} from "../netlify/functions/lib/whatsapp-format.mjs";

test("converts common Markdown into clean WhatsApp text", () => {
  assert.equal(
    formatWhatsAppText("# Fee details\n*Tuition fee* is **₹1,73,000**.\n- B.Tech.\n+ Admission"),
    "Fee details\nTuition fee is ₹1,73,000.\n• B.Tech\n• Admission",
  );
});

test("removes document references and duplicate leading greetings", () => {
  assert.equal(
    formatWhatsAppText("Hello! The provided documents mention that fees are listed below."),
    "Fees are listed below.",
  );
  assert.equal(
    removeLeadingGreeting("Welcome to DBIT! The annual fee is ₹1,73,000."),
    "The annual fee is ₹1,73,000.",
  );
});

test("detects English, Hindi, and Hinglish for the one-time intro", () => {
  assert.equal(detectReplyLanguage("What are the fees?"), "en");
  assert.equal(detectReplyLanguage("फीस कितनी है?"), "hi");
  assert.equal(detectReplyLanguage("fees kitni hai?"), "hinglish");
  assert.match(firstConversationIntro("DBIT", "hi"), /में आपका स्वागत है/u);
  assert.match(firstConversationIntro("DBIT", "hinglish"), /mein welcome/);
  assert.match(followUpHelp("en"), /What would you like to know/);
  assert.match(followUpHelp("hi"), /फीस/u);
  assert.match(followUpHelp("hinglish"), /Fees, admission/);
});

test("sends a first greeting once and language-matched help without another greeting", () => {
  assert.equal(isGreetingOnly("Hi!"), true);
  assert.equal(isGreetingOnly("नमस्ते"), true);
  assert.equal(isGreetingOnly("Hi, what are the fees?"), false);
});
