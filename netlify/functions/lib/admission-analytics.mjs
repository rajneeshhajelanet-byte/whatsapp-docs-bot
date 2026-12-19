import crypto from "node:crypto";
import {
  deleteLeadConversation,
  getAdmissionLead,
  getLeadConversation,
  listAdmissionLeads,
  listQuestionEvents,
  saveAdmissionLead,
  saveLeadConversation,
  saveQuestionEvent,
} from "./admission-store.mjs";

const LEAD_STATUSES = ["New", "Contacted", "Interested", "Applied", "Admitted", "Not interested"];
const CURRENT_STATUSES = [
  "12th appearing",
  "12th passed",
  "Diploma",
];
const EXAMS = ["MHT-CET", "JEE", "None"];
const NO_INPUT = new Set(["skip", "na", "n/a", "none", "not applicable", "छोड़ें", "छोडें"]);
const PROMPTS = {
  en: {
    offer: "Would you like the admission team to contact you?",
    consent: "Before we collect your details: they will be used only by the college admission team to contact you. You can send STOP to opt out. Do you consent?",
    offerYes: "Yes, contact me", consentYes: "I consent", consentNo: "No thanks", name: "What is your name?",
    branch: "Which branch are you interested in?",
    branchText: "Which branch are you interested in? You can type skip.",
    status: "What is your current status?", appearing: "12th appearing",
    passed: "12th passed", diploma: "Diploma",
    exam: "Which entrance exam have you taken or plan to take?", noExam: "None",
    score: "What is your entrance exam score? Reply skip if you do not know it.",
    city: "Which city are you from? Reply skip if you prefer not to share.",
    invalidName: "Please enter your name (2 to 100 characters).",
    declined: "No problem. If you need admission information later, just message us.",
    noSave: "No problem. We will not save your details.",
    expired: "This enquiry form expired. Send an admission question to start again.",
    saved: "Thank you, {name}. Your enquiry has been shared with the college admission team. Reference: {reference}. Send STOP if you no longer want to be contacted.",
    optedOut: "You have been opted out. Your admission enquiry will not receive further contact.",
  },
  hi: {
    offer: "क्या आप चाहते हैं कि प्रवेश टीम आपसे संपर्क करे?",
    consent: "आपकी जानकारी केवल कॉलेज की प्रवेश टीम द्वारा संपर्क करने के लिए उपयोग होगी। बाहर निकलने के लिए STOP भेजें। क्या आप सहमति देते हैं?",
    offerYes: "हाँ, संपर्क करें", consentYes: "सहमति है", consentNo: "नहीं", name: "आपका नाम क्या है?",
    branch: "आप किस शाखा में रुचि रखते हैं?",
    branchText: "आप किस शाखा में रुचि रखते हैं? चाहें तो skip लिखें।",
    status: "आपकी वर्तमान स्थिति क्या है?", appearing: "12वीं में हैं",
    passed: "12वीं पास", diploma: "डिप्लोमा",
    exam: "आपने कौन-सी प्रवेश परीक्षा दी है या देंगे?", noExam: "कोई नहीं",
    score: "प्रवेश परीक्षा में आपका स्कोर क्या है? न पता हो तो skip लिखें।",
    city: "आप किस शहर से हैं? साझा नहीं करना चाहें तो skip लिखें।",
    invalidName: "कृपया अपना नाम लिखें (2 से 100 अक्षर)।",
    declined: "ठीक है। प्रवेश की जानकारी चाहिए तो कभी भी संदेश भेजें।",
    noSave: "ठीक है। आपकी जानकारी सेव नहीं की जाएगी।",
    expired: "यह पूछताछ फ़ॉर्म समाप्त हो गया है। फिर से शुरू करने के लिए प्रवेश से जुड़ा सवाल भेजें।",
    saved: "धन्यवाद, {name}। आपकी पूछताछ प्रवेश टीम को भेज दी गई है। संदर्भ: {reference}। संपर्क नहीं चाहिए तो STOP भेजें।",
    optedOut: "आपको संपर्क सूची से हटा दिया गया है। प्रवेश टीम अब आपसे संपर्क नहीं करेगी।",
  },
  hinglish: {
    offer: "Kya aap chahenge ki admission team aapse contact kare?",
    consent: "Aapki details sirf college admission team ke contact ke liye use hongi. Opt out karne ke liye STOP bhejein. Kya aap consent dete hain?",
    offerYes: "Haan, contact karein", consentYes: "Haan, consent", consentNo: "Nahi", name: "Aapka naam kya hai?",
    branch: "Aap kis branch mein interested hain?",
    branchText: "Aap kis branch mein interested hain? Chahein to skip likhein.",
    status: "Aapka current status kya hai?", appearing: "12th appearing",
    passed: "12th passed", diploma: "Diploma",
    exam: "Aapne kaunsa entrance exam diya hai ya dene wale hain?", noExam: "None",
    score: "Entrance exam mein aapka score kya hai? Nahi pata to skip likhein.",
    city: "Aap kis city se hain? Share nahi karna ho to skip likhein.",
    invalidName: "Apna naam likhein (2 se 100 characters).",
    declined: "Theek hai. Admission info chahiye ho to kabhi bhi message karein.",
    noSave: "Theek hai. Aapki details save nahi hongi.",
    expired: "Yeh enquiry form expire ho gaya. Dobara shuru karne ke liye admission ka sawaal bhejein.",
    saved: "Dhanyavaad, {name}. Aapki enquiry admission team ko bhej di gayi hai. Reference: {reference}. Contact nahi chahiye to STOP bhejein.",
    optedOut: "Aapko opt out kar diya gaya hai. Admission team ab aapse contact nahi karegi.",
  },
};

function normalized(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function promptText(state, key, values = {}) {
  const language = PROMPTS[state?.language] ? state.language : "en";
  return PROMPTS[language][key].replace(/\{(\w+)\}/gu, (_, name) => values[name] || "");
}

function choiceValue(replyId, prefix, choices) {
  if (typeof replyId === "string" && replyId.startsWith(prefix)) {
    const index = Number(replyId.slice(prefix.length));
    if (Number.isInteger(index) && choices[index]) return choices[index];
  }
  const text = normalized(replyId);
  return choices.find((choice) => normalized(choice) === text) || null;
}

export function detectQuestionTopic(question) {
  const text = normalized(question);
  if (/\b(admission|admissions|apply|application|cut[\s-]?off|eligibility|entrance|प्रवेश|अॅडमिशन|कट[\s-]?ऑफ)\b/u.test(text)) return "admission";
  if (/\b(fee|fees|tuition|payment|charges|फीस|शुल्क)\b/u.test(text)) return "fees";
  if (/\b(course|courses|branch|program|programme|degree|बी\.?टेक|कोर्स|शाखा)\b/u.test(text)) return "courses";
  if (/\b(placement|job|recruit|company|प्लेसमेंट|नौकरी)\b/u.test(text)) return "placement";
  if (/\b(timing|timings|hours|open|close|समय|टाइमिंग)\b/u.test(text)) return "timings";
  if (/\b(contact|phone|email|address|location|office|संपर्क|फोन|पता)\b/u.test(text)) return "contact";
  if (/\b(result|marks|cgpa|sgpa|रिजल्ट|नतीजा)\b/u.test(text)) return "results";
  if (/\b(attendance|present|absent|leave|छुट्टी|हाज़िरी|हाजिरी)\b/u.test(text)) return "attendance";
  return "other";
}

export function hasAdmissionIntent(question) {
  return ["admission", "fees", "courses"].includes(detectQuestionTopic(question)) ||
    /\b(eligibility|cut[\s-]?off|cutoff|entrance|admission|प्रवेश|फीस|कोर्स)\b/iu.test(String(question || ""));
}

export function sanitizeQuestion(question) {
  return String(question || "")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, "[email]")
    .replace(/(?:\+?\d[\d\s().-]{8,}\d)/gu, "[phone]")
    .replace(/\b(?:my name is|i am|i'm|mera naam|naam hai)\s+[\p{L}][\p{L}\s'-]{1,60}/giu, "[name]")
    .replace(/\b(?:roll(?:\s*(?:no|number))?[\s:#-]*|enrollment(?:\s*(?:no|number))?[\s:#-]*)[A-Z0-9/-]{2,24}\b/giu, "[student id]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function isUnansweredReply(reply) {
  if (!String(reply || "").trim()) return true;
  return /\b(?:not available|information (?:is )?not (?:available|provided)|don't have (?:that )?information|do not have (?:that )?information|contact the (?:college|admission) office|please contact the office|not specified|not mentioned|not on the website)\b|(?:वेबसाइट पर उपलब्ध नहीं|वेबसाइटवर उपलब्ध नाही|जानकारी उपलब्ध नहीं|कॉलेज कार्यालय से संपर्क|ऑफिस से संपर्क|मुझे जानकारी नहीं)/iu
    .test(String(reply));
}

export function createQuestionEvent({ collegeCode, phone, question, language, answered, timestamp = new Date().toISOString() }) {
  const secret = process.env.APP_SECRET || process.env.WHATSAPP_TOKEN || process.env.GEMINI_API_KEY;
  const digits = String(phone || "").replace(/\D/g, "");
  const userKey = secret
    ? crypto.createHmac("sha256", secret).update(String(phone || "")).digest("hex")
    : crypto.createHash("sha256").update(String(phone || "")).digest("hex");
  return {
    collegeCode,
    college_code: collegeCode,
    topic: detectQuestionTopic(question),
    language: ["en", "hi", "hinglish", "mr"].includes(language) ? language : "en",
    answered: Boolean(answered),
    question: sanitizeQuestion(question),
    phoneMasked: digits ? `***${digits.slice(-4)}` : "",
    userKey,
    timestamp,
  };
}

function buttonPrompt(text, options) {
  return { text, interactive: { type: "button", options } };
}

function listPrompt(text, options) {
  return { text, interactive: { type: "list", options } };
}

function nextPrompt(state, branches) {
  switch (state.stage) {
    case "consent":
      return buttonPrompt(
        promptText(state, "consent"),
        [
          { id: "lead:consent:yes", title: promptText(state, "consentYes") },
          { id: "lead:consent:no", title: promptText(state, "consentNo") },
        ],
      );
    case "name":
      return { text: promptText(state, "name") };
    case "branch":
      if (!branches.length) return { text: promptText(state, "branchText") };
      return listPrompt(promptText(state, "branch"), branches.map((branch, index) => ({
        id: `lead:branch:${index}`,
        title: branch.slice(0, 24),
      })));
    case "currentStatus":
      return buttonPrompt(promptText(state, "status"), CURRENT_STATUSES.map((choice, index) => ({
        id: `lead:status:${index}`,
        title: promptText(state, ["appearing", "passed", "diploma"][index]),
      })));
    case "entranceExam":
      return buttonPrompt(promptText(state, "exam"), EXAMS.map((choice, index) => ({
        id: `lead:exam:${index}`,
        title: choice === "None" ? promptText(state, "noExam") : choice,
      })));
    case "score":
      return { text: promptText(state, "score") };
    case "city":
      return { text: promptText(state, "city") };
    default:
      return null;
  }
}

export function admissionOfferPrompt(language = "en") {
  const state = { language };
  return buttonPrompt(promptText(state, "offer"), [
    { id: "admission:yes", title: promptText(state, "offerYes") },
    { id: "admission:no", title: promptText(state, "consentNo") },
  ]);
}

function affirmative(input, replyId) {
  return replyId === "admission:yes" || replyId === "lead:consent:yes" ||
    /^(yes|y|haan|ha|जी हाँ|हाँ)$/iu.test(normalized(input));
}

function negative(input, replyId) {
  return ["admission:no", "lead:consent:no"].includes(replyId) ||
    /^(no|n|no thanks|nahi|nahin|नहीं)$/iu.test(normalized(input));
}

export async function beginAdmissionLead({ collegeCode, phone, source, firstQuestion, language = "en" }) {
  const existing = await getAdmissionLead(collegeCode, phone);
  if (existing) {
    existing.lastEnquiryAt = new Date().toISOString();
    existing.lastQuestion = sanitizeQuestion(firstQuestion);
    await saveAdmissionLead(existing);
    return { kind: "existing", lead: existing };
  }
  await saveLeadConversation(collegeCode, phone, {
    stage: "offer",
    source: source === "QR" ? "QR" : "direct",
    language: PROMPTS[language] ? language : "en",
    firstQuestion: sanitizeQuestion(firstQuestion),
    details: {},
  });
  return { kind: "offer" };
}

export async function handleAdmissionLeadMessage({ collegeCode, phone, text, replyId, branches = [] }) {
  const input = String(text || "").trim();
  const normalizedInput = normalized(input);
  if (normalizedInput === "stop" || normalizedInput === "unsubscribe" || replyId === "lead:stop") {
    const activeState = await getLeadConversation(collegeCode, phone);
    const existing = await getAdmissionLead(collegeCode, phone);
    if (existing) {
      existing.status = "Not interested";
      existing.optedOutAt = new Date().toISOString();
      await saveAdmissionLead(existing);
    }
    await deleteLeadConversation(collegeCode, phone);
    return existing || activeState
      ? { text: promptText(existing || activeState, "optedOut") }
      : null;
  }
  const state = await getLeadConversation(collegeCode, phone);
  if (!state) return null;
  if (Date.now() - new Date(state.updatedAt).getTime() > 30 * 60 * 1000) {
    await deleteLeadConversation(collegeCode, phone);
    return { text: promptText(state, "expired") };
  }
  if (state.stage === "offer") {
    if (affirmative(input, replyId)) {
      state.stage = "consent";
      await saveLeadConversation(collegeCode, phone, state);
      return nextPrompt(state, branches);
    }
    if (negative(input, replyId)) {
      await deleteLeadConversation(collegeCode, phone);
      return { text: promptText(state, "declined") };
    }
    await deleteLeadConversation(collegeCode, phone);
    return null;
  }
  if (state.stage === "consent") {
    if (negative(input, replyId)) {
      await deleteLeadConversation(collegeCode, phone);
      return { text: promptText(state, "noSave") };
    }
    if (!affirmative(input, replyId)) return nextPrompt(state, branches);
    state.consentedAt = new Date().toISOString();
    state.stage = "name";
    await saveLeadConversation(collegeCode, phone, state);
    return nextPrompt(state, branches);
  }

  if (state.stage === "name") {
    if (input.length < 2 || input.length > 100) return { text: promptText(state, "invalidName") };
    state.details.name = input;
    state.stage = "branch";
  } else if (state.stage === "branch") {
    const branch = branches.length
      ? choiceValue(replyId, "lead:branch:", branches) || branches.find((item) => normalized(item) === normalizedInput)
      : input.length <= 60 ? input : null;
    if (!branch && !NO_INPUT.has(normalizedInput)) {
      return nextPrompt(state, branches);
    }
    if (branch) state.details.branch = branch;
    state.stage = "currentStatus";
  } else if (state.stage === "currentStatus") {
    const status = choiceValue(replyId, "lead:status:", CURRENT_STATUSES) ||
      CURRENT_STATUSES.find((item) => normalized(item) === normalizedInput);
    if (!status && !NO_INPUT.has(normalizedInput)) return nextPrompt(state, branches);
    if (status) state.details.currentStatus = status;
    state.stage = "entranceExam";
  } else if (state.stage === "entranceExam") {
    const exam = choiceValue(replyId, "lead:exam:", EXAMS) ||
      EXAMS.find((item) => normalized(item) === normalizedInput);
    if (!exam && !NO_INPUT.has(normalizedInput)) return nextPrompt(state, branches);
    if (exam) state.details.entranceExam = exam;
    state.stage = !exam || exam === "None" ? "city" : "score";
  } else if (state.stage === "score") {
    if (!NO_INPUT.has(normalizedInput)) state.details.score = input.slice(0, 30);
    state.stage = "city";
  } else if (state.stage === "city") {
    if (!NO_INPUT.has(normalizedInput)) state.details.city = input.slice(0, 100);
    const lead = await saveAdmissionLead({
      collegeCode,
      phone,
      ...state.details,
      source: state.source,
      language: state.language,
      firstQuestion: state.firstQuestion,
      consentedAt: state.consentedAt,
      status: "New",
      notes: "",
      assignedTo: "",
    });
    await deleteLeadConversation(collegeCode, phone);
    return {
      text: promptText(state, "saved", {
        name: lead.name,
        reference: lead.id.slice(0, 8).toUpperCase(),
      }),
    };
  }

  await saveLeadConversation(collegeCode, phone, state);
  return nextPrompt(state, branches);
}

export async function upsertAdmissionLeadDetails(collegeCode, leadId, patch) {
  const leads = await listAdmissionLeads(collegeCode);
  const lead = leads.find((item) => item.id === leadId);
  if (!lead) return null;
  const allowedStatuses = new Set(LEAD_STATUSES);
  if (patch.status !== undefined && !allowedStatuses.has(patch.status)) {
    throw new Error("Choose a supported admission lead status.");
  }
  if (patch.status !== undefined) lead.status = patch.status;
  if (patch.notes !== undefined) lead.notes = String(patch.notes).slice(0, 2000);
  if (patch.assignedTo !== undefined) lead.assignedTo = String(patch.assignedTo).slice(0, 100);
  return saveAdmissionLead(lead);
}

export async function getAdmissionInsights(collegeCode) {
  const [events, leads] = await Promise.all([
    listQuestionEvents(collegeCode),
    listAdmissionLeads(collegeCode),
  ]);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekStart = today - ((now.getDay() + 6) % 7) * 86400000;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const inRange = (event, start) => new Date(event.timestamp).getTime() >= start;
  const week = events.filter((event) => inRange(event, weekStart));
  const month = events.filter((event) => inRange(event, monthStart));
  const questionCounts = (items) => {
    const groups = [];
    for (const event of items) {
      const question = sanitizeQuestion(event.question);
      const key = normalized(question).replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
      let group = groups.find((candidate) => {
        if (candidate.key === key) return true;
        const left = new Set(key.split(" ").filter(Boolean));
        const right = new Set(candidate.key.split(" ").filter(Boolean));
        if (!left.size || !right.size) return false;
        const intersection = [...left].filter((word) => right.has(word)).length;
        return intersection / (left.size + right.size - intersection) >= 0.65;
      });
      if (!group) {
        group = { key, question, count: 0, unanswered: !event.answered, topic: event.topic };
        groups.push(group);
      }
      group.count += 1;
      group.unanswered ||= !event.answered;
    }
    return groups.sort((a, b) => b.count - a.count).slice(0, 30);
  };
  const countBy = (items, property) => Object.fromEntries(items.reduce((counts, item) => {
    const key = item[property] || "other";
    counts.set(key, (counts.get(key) || 0) + 1);
    return counts;
  }, new Map()));
  const daily = new Map();
  const hours = new Map();
  const uniqueUsers = new Set();
  for (const event of month) {
    const date = new Date(event.timestamp);
    const day = date.toISOString().slice(0, 10);
    daily.set(day, (daily.get(day) || 0) + 1);
    hours.set(date.getHours(), (hours.get(date.getHours()) || 0) + 1);
    uniqueUsers.add(event.userKey);
  }
  const statusCounts = countBy(leads, "status");
  return {
    generatedAt: now.toISOString(),
    totals: {
      today: events.filter((event) => new Date(event.timestamp).getTime() >= today).length,
      week: week.length,
      month: month.length,
      uniqueUsers: uniqueUsers.size,
    },
    topics: {
      week: countBy(week, "topic"),
      month: countBy(month, "topic"),
    },
    topQuestions: {
      week: questionCounts(week),
      month: questionCounts(month),
    },
    unanswered: questionCounts(month.filter((event) => !event.answered)).filter((item) => item.unanswered),
    daily: [...daily].map(([date, count]) => ({ date, count })).sort((a, b) => a.date.localeCompare(b.date)),
    languages: countBy(month, "language"),
    peakHour: [...hours].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    leadFunnel: {
      enquiries: events.filter((event) => ["admission", "fees", "courses"].includes(event.topic)).length,
      leads: leads.length,
      contacted: leads.filter((lead) => ["Contacted", "Interested", "Applied", "Admitted"].includes(lead.status)).length,
      admitted: statusCounts.Admitted || 0,
    },
  };
}

export function filterAdmissionLeads(leads, filters = {}) {
  const from = filters.from ? new Date(`${filters.from}T00:00:00.000Z`).getTime() : 0;
  const to = filters.to ? new Date(`${filters.to}T23:59:59.999Z`).getTime() : Infinity;
  const minScore = filters.minScore === "" || filters.minScore == null ? -Infinity : Number(filters.minScore);
  const maxScore = filters.maxScore === "" || filters.maxScore == null ? Infinity : Number(filters.maxScore);
  const search = normalized(filters.search);
  return leads.filter((lead) => {
    const score = Number.parseFloat(lead.score);
    const haystack = normalized([
      lead.name, lead.phone, lead.branch, lead.city, lead.firstQuestion, lead.notes, lead.assignedTo,
    ].join(" "));
    return (!filters.branch || lead.branch === filters.branch) &&
      (!filters.status || lead.status === filters.status) &&
      new Date(lead.createdAt).getTime() >= from &&
      new Date(lead.createdAt).getTime() <= to &&
      (Number.isNaN(score) ? minScore === -Infinity && maxScore === Infinity : score >= minScore && score <= maxScore) &&
      (!search || haystack.includes(search));
  });
}

export { LEAD_STATUSES };
