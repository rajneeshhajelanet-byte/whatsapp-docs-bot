export function removeLeadingGreeting(input) {
  return String(input || "")
    .replace(/^(?:hello|hi|hey|namaste|नमस्ते|नमस्कार|welcome(?:\s+to\s+[^.!?\n]+)?)[,!.\s]+/iu, "")
    .trim();
}

export function formatWhatsAppText(input) {
  return String(input || "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)")
    .replace(/\*\*(.+?)\*\*/gs, "$1")
    .replace(/__(.+?)__/gs, "$1")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1")
    .replace(/(?<!_)_([^_\n]+)_(?!_)/g, "$1")
    .replace(/^(\s*)[-+*]\s+/gm, "$1• ")
    .replace(/\bB\.Tech\.(?=\s|$|[,;:!?])/gi, "B.Tech")
    .replace(/\b(?:the\s+)?provided\s+(?:college\s+)?(?:documents?|docs|context|files)\s+(?:mention|say|state|indicate)\s+(?:that\s+)?/gi, "")
    .replace(/\b(?:according\s+to|as\s+mentioned\s+in|based\s+on)\s+(?:the\s+)?(?:provided\s+)?(?:college\s+)?(?:documents?|docs|context|files)\b[:,]?\s*/gi, "")
    .replace(/\b(?:the\s+)?(?:documents?|docs|context|files)\s+(?:say|show|state|indicate)\s+(?:that\s+)?/gi, "")
    .replace(/^(?:hello|hi|hey|namaste|नमस्ते|नमस्कार)[,!.\s]+/iu, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^([a-z])/, (match) => match.toUpperCase())
    .trim();
}

export function isGreetingOnly(text) {
  return /^(?:hi|hello|hey|namaste|नमस्ते|नमस्कार)[!.?,\s]*$/iu.test(String(text || "").trim());
}

export function detectReplyLanguage(text) {
  if (/[\u0900-\u097f]/u.test(text)) return "hi";
  if (/\b(kya|hai|hain|kitna|kitni|kaise|kab|kahan|mujhe|batao|chahiye|mein|mera|meri|aap|ka|ki|ke|kripya|dhanyavaad)\b/i.test(text)) {
    return "hinglish";
  }
  return "en";
}

const NOT_ON_WEBSITE_TRANSLATIONS = {
  hi: "यह जानकारी वेबसाइट पर उपलब्ध नहीं है।",
  mr: "ही माहिती वेबसाइटवर उपलब्ध नाही.",
  hinglish: "Yeh jaankari website par nahi hai.",
};

/** The fixed "not found" reply; a non-English user also gets it in their language. */
export function notOnWebsiteReply(language) {
  const translated = NOT_ON_WEBSITE_TRANSLATIONS[language];
  return translated ? `This information is not on the website.\n${translated}` : "This information is not on the website.";
}

export function firstConversationIntro(collegeName, language) {
  if (language === "mr") {
    return `${collegeName} मध्ये आपले स्वागत आहे. मी फी, प्रवेश आणि उपलब्ध अभ्यासक्रमांबद्दल माहिती देऊ शकतो.`;
  }
  if (language === "hi") {
    return `${collegeName} में आपका स्वागत है। मैं कॉलेज की फीस, प्रवेश और उपलब्ध पाठ्यक्रमों की जानकारी में मदद कर सकता हूँ।`;
  }
  if (language === "hinglish") {
    return `${collegeName} mein welcome! Main fees, admission aur available courses ki jaankari mein madad kar sakta hoon.`;
  }
  return `Welcome to ${collegeName}. I can help with fees, admissions, and available courses.`;
}

export function followUpHelp(language) {
  if (language === "mr") return "फी, प्रवेश किंवा उपलब्ध अभ्यासक्रमांबद्दल तुम्हाला काय जाणून घ्यायचे आहे?";
  if (language === "hi") return "मैं फीस, प्रवेश और उपलब्ध पाठ्यक्रमों के बारे में क्या बताऊँ?";
  if (language === "hinglish") return "Fees, admission ya available courses ke baare mein kya jaanna hai?";
  return "What would you like to know about fees, admissions, or available courses?";
}
