import crypto from "node:crypto";
import {
  deleteStudentAuth,
  getCertificateRequest,
  getStudentAuth,
  getStudentById,
  getStudentsByPhone,
  listCertificateRequests,
  listScholarshipSchemes,
  normalizeStudentPhone,
  saveCertificateRequest,
  saveStudentAuth,
} from "./college-services-store.mjs";

const SESSION_TTL_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const REQUEST_TYPES = [
  "Bonafide certificate",
  "Character certificate",
  "Leaving/transfer certificate",
  "Fee receipt copy",
];
const TEXT = {
  en: {
    consent: "To handle certificate requests, the college will use your details only to verify your identity and process the request. Do you consent?",
    yes: "I consent",
    no: "No thanks",
    roll: "Enter your roll number.",
    dob: "Enter your date of birth as YYYY-MM-DD.",
    invalidDob: "Date of birth must use YYYY-MM-DD. Please try again.",
    unregistered: "This number is not registered with the college. Please contact the office.",
    wrong: "Those details did not match a student record linked to this WhatsApp number. Please check and enter your roll number again.",
    locked: "Too many verification attempts. Please try again in 30 minutes or contact the college office.",
    expired: "Your verification session expired. Please start again from the certificate menu.",
    declined: "No problem. Your details were not used for a certificate request.",
    purpose: "Briefly state the purpose for this certificate request.",
    invalidPurpose: "Please enter a short purpose (3 to 300 characters).",
    menu: "Choose the certificate you need.",
    noServices: "Certificate requests are currently unavailable. Please contact the college office.",
    noRequests: "No certificate requests are enabled right now.",
    saved: "Your {type} request is submitted. Ticket: {ticket}. You can check it by sending: status {ticket}.",
    statusNotFound: "That ticket was not found for your verified student account.",
    status: "Ticket {ticket}: {status}.{remarks}",
    menuTitle: "Certificate requests",
    ticket: "Certificate request",
  },
  hi: {
    consent: "सर्टिफिकेट अनुरोध के लिए आपकी जानकारी का उपयोग केवल पहचान सत्यापन और अनुरोध पूरा करने के लिए होगा। क्या आप सहमति देते हैं?",
    yes: "सहमति है",
    no: "नहीं",
    roll: "अपना रोल नंबर लिखें।",
    dob: "जन्मतिथि YYYY-MM-DD में लिखें।",
    invalidDob: "जन्मतिथि YYYY-MM-DD में लिखें और फिर कोशिश करें।",
    unregistered: "यह नंबर कॉलेज में पंजीकृत नहीं है। कृपया कार्यालय से संपर्क करें।",
    wrong: "ये जानकारी इस WhatsApp नंबर से जुड़े छात्र रिकॉर्ड से मेल नहीं खाती। रोल नंबर फिर से जांचकर लिखें।",
    locked: "कई गलत कोशिशें हुई हैं। 30 मिनट बाद फिर कोशिश करें या कॉलेज कार्यालय से संपर्क करें।",
    expired: "आपका सत्यापन सत्र समाप्त हो गया है। सर्टिफिकेट मेनू से फिर शुरू करें।",
    declined: "ठीक है। सर्टिफिकेट अनुरोध के लिए आपकी जानकारी का उपयोग नहीं किया गया।",
    purpose: "इस सर्टिफिकेट अनुरोध का उद्देश्य संक्षेप में लिखें।",
    invalidPurpose: "कृपया उद्देश्य 3 से 300 अक्षरों में लिखें।",
    menu: "आपको कौन-सा सर्टिफिकेट चाहिए?",
    noServices: "सर्टिफिकेट अनुरोध अभी उपलब्ध नहीं हैं। कृपया कॉलेज कार्यालय से संपर्क करें।",
    noRequests: "अभी कोई सर्टिफिकेट अनुरोध सक्षम नहीं है।",
    saved: "आपका {type} अनुरोध जमा हो गया है। टिकट: {ticket}। स्थिति देखने के लिए भेजें: status {ticket}.",
    statusNotFound: "यह टिकट आपके सत्यापित छात्र खाते में नहीं मिला।",
    status: "टिकट {ticket}: {status}।{remarks}",
    menuTitle: "सर्टिफिकेट अनुरोध",
    ticket: "सर्टिफिकेट अनुरोध",
  },
  hinglish: {
    consent: "Certificate request ke liye aapki details sirf identity verify aur request process karne ke kaam aayengi. Kya aap consent dete hain?",
    yes: "Haan, consent",
    no: "Nahi",
    roll: "Apna roll number bhejein.",
    dob: "Date of birth YYYY-MM-DD format mein bhejein.",
    invalidDob: "Date of birth YYYY-MM-DD mein bhejein aur phir try karein.",
    unregistered: "Yeh number college mein registered nahi hai. Kripya office se contact karein.",
    wrong: "Yeh details is WhatsApp number se linked student record se match nahi hui. Roll number check karke phir bhejein.",
    locked: "Bahut attempts ho gaye. 30 minute baad try karein ya college office se contact karein.",
    expired: "Aapka verification session expire ho gaya. Certificate menu se dobara shuru karein.",
    declined: "Theek hai. Certificate request ke liye aapki details use nahi hui.",
    purpose: "Certificate request ka purpose short mein batayein.",
    invalidPurpose: "Purpose 3 se 300 characters mein likhein.",
    menu: "Kaunsa certificate chahiye?",
    noServices: "Certificate requests abhi available nahi hain. College office se contact karein.",
    noRequests: "Abhi koi certificate request enabled nahi hai.",
    saved: "Aapka {type} request submit ho gaya. Ticket: {ticket}. Status check karne ke liye bhejein: status {ticket}.",
    statusNotFound: "Yeh ticket aapke verified student account mein nahi mila.",
    status: "Ticket {ticket}: {status}.{remarks}",
    menuTitle: "Certificate requests",
    ticket: "Certificate request",
  },
};

function languageText(language, key, values = {}) {
  const dictionary = TEXT[language] || TEXT.en;
  return dictionary[key].replace(/\{(\w+)\}/gu, (_, name) => values[name] || "");
}

function textReply(language, key, values) {
  return { text: languageText(language, key, values) };
}

function optionsReply(text, type, options, buttonTitle, sectionTitle) {
  return {
    text,
    interactive: { type, options, buttonTitle, sectionTitle },
  };
}

function yesReply(language) {
  return optionsReply(languageText(language, "consent"), "button", [
    { id: "certificate:consent:yes", title: languageText(language, "yes") },
    { id: "certificate:consent:no", title: languageText(language, "no") },
  ]);
}

function requestMenu(language) {
  return optionsReply(
    languageText(language, "menu"),
    "list",
    REQUEST_TYPES.map((title, index) => ({ id: `certificate:type:${index}`, title })),
    "Choose certificate",
    languageText(language, "menuTitle"),
  );
}

function scholarshipConsentReply(language) {
  const consent = {
    en: "To show college scholarship information, we will use your roll number and date of birth only to verify your student record. Do you consent?",
    hi: "कॉलेज की छात्रवृत्ति जानकारी दिखाने के लिए आपका रोल नंबर और जन्मतिथि केवल छात्र रिकॉर्ड सत्यापित करने हेतु उपयोग होंगे। क्या आप सहमति देते हैं?",
    hinglish: "College scholarship information dikhane ke liye roll number aur date of birth sirf student record verify karne ke kaam aayenge. Kya aap consent dete hain?",
  };
  const yes = { en: "I consent", hi: "सहमति है", hinglish: "Haan, consent" };
  const no = { en: "No thanks", hi: "नहीं", hinglish: "Nahi" };
  return optionsReply(consent[language] || consent.en, "button", [
    { id: "scholarship:consent:yes", title: yes[language] || yes.en },
    { id: "scholarship:consent:no", title: no[language] || no.en },
  ]);
}

function scholarshipText(language, key) {
  const messages = {
    consentDeclined: {
      en: "No problem. Your details were not used to access scholarship information.",
      hi: "ठीक है। छात्रवृत्ति जानकारी के लिए आपकी जानकारी का उपयोग नहीं किया गया।",
      hinglish: "Theek hai. Scholarship information ke liye aapki details use nahi hui.",
    },
    roll: {
      en: "Enter your roll number.",
      hi: "अपना रोल नंबर लिखें।",
      hinglish: "Apna roll number bhejein.",
    },
    schemes: {
      en: "Choose a scholarship scheme.",
      hi: "छात्रवृत्ति योजना चुनें।",
      hinglish: "Scholarship scheme choose karein.",
    },
    unavailable: {
      en: "Scholarship information is currently unavailable. Please contact the college office.",
      hi: "छात्रवृत्ति जानकारी अभी उपलब्ध नहीं है। कृपया कॉलेज कार्यालय से संपर्क करें।",
      hinglish: "Scholarship information abhi available nahi hai. College office se contact karein.",
    },
    none: {
      en: "No active scholarship schemes are listed by the college right now. Please contact the college office.",
      hi: "कॉलेज ने अभी कोई सक्रिय छात्रवृत्ति योजना सूचीबद्ध नहीं की है। कृपया कॉलेज कार्यालय से संपर्क करें।",
      hinglish: "College ne abhi koi active scholarship scheme list nahi ki hai. College office se contact karein.",
    },
    notFound: {
      en: "That scholarship is no longer available. Send “scholarships” to see the current list.",
      hi: "यह छात्रवृत्ति अब उपलब्ध नहीं है। मौजूदा सूची के लिए “scholarships” भेजें।",
      hinglish: "Yeh scholarship ab available nahi hai. Current list ke liye “scholarships” bhejein.",
    },
  };
  return messages[key][language] || messages[key].en;
}

async function scholarshipMenu(collegeCode, language, offset = 0) {
  const schemes = (await listScholarshipSchemes(collegeCode)).filter((scheme) => scheme.enabled !== false);
  if (!schemes.length) return { text: scholarshipText(language, "none") };
  const pageSize = 9;
  const safeOffset = Number.isInteger(offset) && offset >= 0 && offset < schemes.length
    ? Math.floor(offset / pageSize) * pageSize
    : 0;
  const options = schemes.slice(safeOffset, safeOffset + pageSize).map((scheme) => ({
    id: `scholarship:scheme:${scheme.id}`,
    title: scheme.name,
  }));
  if (safeOffset + pageSize < schemes.length) {
    options.push({
      id: `scholarship:more:${safeOffset + pageSize}`,
      title: language === "hi" ? "और योजनाएँ" : "More schemes",
    });
  }
  return optionsReply(
    scholarshipText(language, "schemes"),
    "list",
    options,
    "Choose scheme",
    "Scholarships",
  );
}

function scholarshipDetails(language, scheme) {
  const documents = scheme.requiredDocuments.length
    ? scheme.requiredDocuments.map((item) => `• ${item}`).join("\n")
    : ({
      hi: "कृपया कॉलेज कार्यालय से पूछें।",
      hinglish: "College office se confirm karein.",
      en: "Please check with the college office.",
    }[language] || "Please check with the college office.");
  const labels = {
    hi: ["पात्रता", "ज़रूरी दस्तावेज़"],
    hinglish: ["Eligibility", "Required documents"],
    en: ["Eligibility", "Documents required"],
  }[language] || ["Eligibility", "Documents required"];
  return { text: `${scheme.name}\n${labels[0]}: ${scheme.eligibility}\n${labels[1]}:\n${documents}` };
}

function scholarshipIntent(text, replyId) {
  return replyId === "scholarship:start" ||
    replyId === "services:scholarship" ||
    /\b(scholarships?|financial aid)\b/iu.test(String(text || ""));
}

async function handleScholarshipMessage({
  collegeCode,
  phone,
  input,
  replyId,
  enabled,
  certificateEnabled,
  language,
  now,
  normalizedPhone,
  auth,
  flow,
  verified,
}) {
  const isFlow = flow?.service === "scholarship";
  const schemeId = replyId.startsWith("scholarship:scheme:")
    ? replyId.slice("scholarship:scheme:".length)
    : "";
  const pageOffset = replyId.match(/^scholarship:more:(\d+)$/u);
  const isIntent = scholarshipIntent(input, replyId);
  const isServiceMenu = /^(menu|services)$/iu.test(input);
  if (!isFlow && !schemeId && !pageOffset && !isIntent && !(isServiceMenu && (enabled || certificateEnabled))) return null;
  if (!isFlow && !schemeId && !pageOffset && isServiceMenu && (enabled || certificateEnabled)) {
    const options = [];
    const titles = {
      en: ["Certificate requests", "Scholarships", "Choose a college service."],
      hi: ["सर्टिफिकेट अनुरोध", "छात्रवृत्ति", "कॉलेज सेवा चुनें।"],
      hinglish: ["Certificate requests", "Scholarships", "College service choose karein."],
    }[language] || ["Certificate requests", "Scholarships", "Choose a college service."];
    if (certificateEnabled) options.push({ id: "services:certificate", title: titles[0] });
    if (enabled) options.push({ id: "services:scholarship", title: titles[1] });
    return optionsReply(titles[2], "list", options, "View services", "Available services");
  }
  if (!enabled) {
    if (isFlow) {
      auth.flow = null;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
    }
    return { text: scholarshipText(language, "unavailable") };
  }
  if (!(await getStudentsByPhone(collegeCode, normalizedPhone)).length) {
    if (isFlow) {
      auth.flow = null;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
    }
    return textReply(language, "unregistered");
  }
  if (isFlow && now - new Date(flow.updatedAt).getTime() > 30 * 60 * 1000) {
    auth.flow = null;
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return textReply(flow.language || language, "expired");
  }

  if (isFlow && flow.stage === "scholarshipConsent") {
    const declined = replyId === "scholarship:consent:no" || /^(no|nahi|nahin|नहीं)$/iu.test(input);
    if (declined) {
      auth.flow = null;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return { text: scholarshipText(flow.language, "consentDeclined") };
    }
    if (replyId !== "scholarship:consent:yes" && !/^(yes|y|haan|ha|हाँ|सहमति है)$/iu.test(input)) {
      return scholarshipConsentReply(flow.language);
    }
    flow.consentedAt = new Date(now).toISOString();
    if (verified.student) {
      auth.flow = null;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return scholarshipMenu(collegeCode, flow.language);
    }
    auth.flow = { ...flow, stage: "scholarshipRoll", updatedAt: new Date(now).toISOString() };
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return { text: scholarshipText(flow.language, "roll") };
  }

  if (isFlow && flow.stage === "scholarshipRoll") {
    const rollNo = input.replace(/\s+/g, "").toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9/-]{1,39}$/u.test(rollNo)) {
      return { text: scholarshipText(flow.language, "roll") };
    }
    auth.flow = { ...flow, stage: "scholarshipDob", rollNo, updatedAt: new Date(now).toISOString() };
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return textReply(flow.language, "dob");
  }

  if (isFlow && flow.stage === "scholarshipDob") {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(input)) return textReply(flow.language, "invalidDob");
    const candidates = await getStudentsByPhone(collegeCode, normalizedPhone);
    const student = candidates.find((candidate) =>
      candidate.rollNo === flow.rollNo && candidate.dob === input);
    if (!student) {
      auth.failedAttempts = (auth.failedAttempts || 0) + 1;
      auth.flow = null;
      if (auth.failedAttempts >= MAX_ATTEMPTS) {
        auth.failedAttempts = 0;
        auth.blockedUntil = now + LOCKOUT_MS;
        await saveStudentAuth(collegeCode, normalizedPhone, auth);
        return textReply(flow.language, "locked");
      }
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      const retry = textReply(flow.language, "wrong");
      retry.text += ` ${MAX_ATTEMPTS - auth.failedAttempts} attempt(s) remaining.`;
      return retry;
    }
    auth.failedAttempts = 0;
    auth.blockedUntil = 0;
    auth.session = {
      studentId: student.id,
      verifiedAt: new Date(now).toISOString(),
      expiresAt: now + SESSION_TTL_MS,
      consentedAt: flow.consentedAt,
    };
    auth.flow = null;
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return scholarshipMenu(collegeCode, flow.language);
  }

  if (schemeId) {
    if (!verified.student) {
      auth.flow = {
        service: "scholarship",
        stage: "scholarshipConsent",
        language,
        updatedAt: new Date(now).toISOString(),
      };
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return scholarshipConsentReply(language);
    }
    const scheme = (await listScholarshipSchemes(collegeCode))
      .find((item) => item.id === schemeId && item.enabled !== false);
    return scheme ? scholarshipDetails(language, scheme) : { text: scholarshipText(language, "notFound") };
  }
  if (pageOffset) {
    if (!verified.student) {
      auth.flow = {
        service: "scholarship",
        stage: "scholarshipConsent",
        language,
        updatedAt: new Date(now).toISOString(),
      };
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return scholarshipConsentReply(language);
    }
    return scholarshipMenu(collegeCode, language, Number(pageOffset[1]));
  }

  if (!verified.student || isIntent) {
    auth.flow = {
      service: "scholarship",
      stage: "scholarshipConsent",
      language,
      updatedAt: new Date(now).toISOString(),
    };
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return scholarshipConsentReply(language);
  }
  return scholarshipMenu(collegeCode, language);
}

function certificateType(replyId, text) {
  if (typeof replyId === "string" && replyId.startsWith("certificate:type:")) {
    const index = Number(replyId.slice("certificate:type:".length));
    if (REQUEST_TYPES[index]) return REQUEST_TYPES[index];
  }
  const normalized = String(text || "").trim().toLowerCase();
  return REQUEST_TYPES.find((type) => type.toLowerCase() === normalized) || null;
}

function isCertificateIntent(text, replyId) {
  return replyId === "services:certificate" ||
    /\b(certificate|bonafide|character certificate|leaving certificate|transfer certificate|fee receipt copy)\b/iu
      .test(String(text || ""));
}

function statusTicket(text) {
  return String(text || "").trim().match(/^status\s+([A-Z0-9]{2,12}-REQ-\d{4,6})$/iu)?.[1]?.toUpperCase() || "";
}

function createTicketCode() {
  return String(crypto.randomInt(1000, 1_000_000));
}

async function findTicket(collegeCode) {
  const existing = new Set((await listCertificateRequests(collegeCode)).map((item) => item.ticket));
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const ticket = `${collegeCode}-REQ-${createTicketCode()}`;
    if (!existing.has(ticket)) return ticket;
  }
  throw new Error("Could not allocate a unique certificate request ticket.");
}

async function getValidSession(collegeCode, phone, now) {
  const auth = await getStudentAuth(collegeCode, phone);
  if (auth?.blockedUntil > now) return { blocked: true, auth };
  if (!auth?.session?.studentId) return { student: null, auth: auth || {} };
  if (auth.session.expiresAt <= now) {
    auth.session = null;
    await saveStudentAuth(collegeCode, phone, auth);
    return { expired: true, student: null, auth };
  }
  const student = await getStudentById(collegeCode, auth.session.studentId);
  return student ? { student, auth } : { student: null, auth };
}

async function beginFlow(collegeCode, phone, action, language, ticket = "") {
  const normalizedPhone = normalizeStudentPhone(phone);
  if (!normalizedPhone) return textReply(language, "unregistered");
  const students = await getStudentsByPhone(collegeCode, normalizedPhone);
  if (!students.length) return textReply(language, "unregistered");
  const auth = (await getStudentAuth(collegeCode, normalizedPhone)) || {};
  if (auth.blockedUntil > Date.now()) return textReply(language, "locked");
  auth.flow = {
    stage: "consent",
    action,
    ticket,
    language,
    updatedAt: new Date().toISOString(),
  };
  await saveStudentAuth(collegeCode, normalizedPhone, auth);
  return yesReply(language);
}

export async function handleCertificateMessage({
  collegeCode,
  phone,
  text,
  replyId = "",
  enabled = false,
  scholarshipsEnabled = false,
  language = "en",
  now = Date.now(),
}) {
  const normalizedPhone = normalizeStudentPhone(phone);
  if (!normalizedPhone) return null;
  const input = String(text || "").trim();
  const auth = (await getStudentAuth(collegeCode, normalizedPhone)) || {};
  const flow = auth.flow;
  const ticket = statusTicket(input);
  const verified = await getValidSession(collegeCode, normalizedPhone, now);
  if (verified.blocked) return textReply(flow?.language || language, "locked");
  if (verified.expired) auth.session = null;

  const scholarshipReply = await handleScholarshipMessage({
    collegeCode,
    phone,
    input,
    replyId,
    enabled: scholarshipsEnabled,
    certificateEnabled: enabled,
    language,
    now,
    normalizedPhone,
    auth,
    flow,
    verified,
  });
  if (scholarshipReply) return scholarshipReply;

  if (!enabled && flow?.action === "request") {
    auth.flow = null;
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return textReply(flow.language || language, "noServices");
  }

  if (flow && now - new Date(flow.updatedAt).getTime() > 30 * 60 * 1000) {
    auth.flow = null;
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return textReply(flow.language || language, "expired");
  }

  if (flow?.stage === "consent") {
    if (replyId === "certificate:consent:no" || /^no|nahi|nahin|नहीं$/iu.test(input)) {
      auth.flow = null;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return textReply(flow.language, "declined");
    }
    if (replyId !== "certificate:consent:yes" && !/^(yes|y|haan|ha|हाँ|सहमति है)$/iu.test(input)) {
      return yesReply(flow.language);
    }
    auth.flow = {
      ...flow,
      stage: "roll",
      consentedAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    };
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return textReply(flow.language, "roll");
  }

  if (flow?.stage === "roll") {
    const rollNo = input.replace(/\s+/g, "").toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9/-]{1,39}$/u.test(rollNo)) return textReply(flow.language, "roll");
    auth.flow = { ...flow, stage: "dob", rollNo, updatedAt: new Date(now).toISOString() };
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return textReply(flow.language, "dob");
  }

  if (flow?.stage === "dob") {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(input)) return textReply(flow.language, "invalidDob");
    const candidates = await getStudentsByPhone(collegeCode, normalizedPhone);
    const student = candidates.find((candidate) =>
      candidate.rollNo === flow.rollNo && candidate.dob === input);
    if (!student) {
      auth.failedAttempts = (auth.failedAttempts || 0) + 1;
      auth.flow = null;
      if (auth.failedAttempts >= MAX_ATTEMPTS) {
        auth.failedAttempts = 0;
        auth.blockedUntil = now + LOCKOUT_MS;
        await saveStudentAuth(collegeCode, normalizedPhone, auth);
        return textReply(flow.language, "locked");
      }
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      const retry = textReply(flow.language, "wrong");
      retry.text += ` ${MAX_ATTEMPTS - auth.failedAttempts} attempt(s) remaining.`;
      return retry;
    }
    auth.failedAttempts = 0;
    auth.blockedUntil = 0;
    auth.session = {
      studentId: student.id,
      verifiedAt: new Date(now).toISOString(),
      expiresAt: now + SESSION_TTL_MS,
      consentedAt: flow.consentedAt,
    };
    auth.flow = null;
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    if (flow.action === "status") {
      const request = await getCertificateRequest(collegeCode, flow.ticket);
      if (!request || request.studentId !== student.id) return textReply(flow.language, "statusNotFound");
      const remarks = request.remarks ? ` ${request.remarks}` : "";
      return textReply(flow.language, "status", {
        ticket: request.ticket,
        status: request.status,
        remarks,
      });
    }
    if (flow.requestType) {
      await saveStudentAuth(collegeCode, normalizedPhone, {
        ...auth,
        flow: {
          stage: "purpose",
          action: "request",
          requestType: flow.requestType,
          language: flow.language,
          updatedAt: new Date(now).toISOString(),
        },
      });
      return textReply(flow.language, "purpose");
    }
    return requestMenu(flow.language);
  }

  if (flow?.stage === "purpose") {
    const student = verified.student;
    if (!student) {
      auth.session = null;
      auth.flow = { ...flow, stage: "consent", updatedAt: new Date(now).toISOString() };
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return yesReply(flow.language);
    }
    if (input.length < 3 || input.length > 300) return textReply(flow.language, "invalidPurpose");
    const newTicket = await findTicket(collegeCode);
    await saveCertificateRequest({
      ticket: newTicket,
      collegeCode,
      college_code: collegeCode,
      studentId: student.id,
      rollNo: student.rollNo,
      name: student.name,
      phone: normalizedPhone,
      requestType: flow.requestType,
      purpose: input,
      status: "New",
      remarks: "",
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      language: flow.language,
    });
    auth.flow = null;
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return textReply(flow.language, "saved", { type: flow.requestType, ticket: newTicket });
  }

  if (ticket) {
    if (!verified.student) return beginFlow(collegeCode, normalizedPhone, "status", language, ticket);
    const request = await getCertificateRequest(collegeCode, ticket);
    if (!request || request.studentId !== verified.student.id) return textReply(language, "statusNotFound");
    return textReply(language, "status", {
      ticket,
      status: request.status,
      remarks: request.remarks ? ` ${request.remarks}` : "",
    });
  }

  if (!enabled) {
    if (/^(menu|services)$/iu.test(input)) return textReply(language, "noRequests");
    return isCertificateIntent(input, replyId) ? textReply(language, "noServices") : null;
  }

  if (flow?.stage === "purpose") return textReply(flow.language, "purpose");
  if (flow) return null;

  if (/^(menu|services)$/iu.test(input)) {
    return optionsReply(languageText(language, "menuTitle"), "list", [
      { id: "services:certificate", title: languageText(language, "ticket") },
    ], "View services", "Available services");
  }
  if (replyId.startsWith("certificate:type:") || certificateType(replyId, input)) {
    if (!verified.student) {
      const selectedType = certificateType(replyId, input);
      const prompt = await beginFlow(collegeCode, normalizedPhone, "request", language);
      if (selectedType && prompt.interactive) {
        const currentAuth = (await getStudentAuth(collegeCode, normalizedPhone)) || {};
        currentAuth.flow = {
          ...currentAuth.flow,
          requestType: selectedType,
          updatedAt: new Date(now).toISOString(),
        };
        await saveStudentAuth(collegeCode, normalizedPhone, currentAuth);
      }
      return prompt;
    }
    const selectedType = certificateType(replyId, input);
    if (!selectedType) return requestMenu(language);
    const nextAuth = { ...verified.auth, flow: {
      stage: "purpose",
      action: "request",
      requestType: selectedType,
      language,
      updatedAt: new Date(now).toISOString(),
    } };
    await saveStudentAuth(collegeCode, normalizedPhone, nextAuth);
    return textReply(language, "purpose");
  }

  if (isCertificateIntent(input, replyId)) {
    if (!verified.student) return beginFlow(collegeCode, normalizedPhone, "request", language);
    return requestMenu(language);
  }
  return null;
}

export async function getActiveVerifiedStudent(collegeCode, phone, now = Date.now()) {
  const verified = await getValidSession(collegeCode, normalizeStudentPhone(phone), now);
  return verified.student || null;
}

export async function updateCertificateRequest(collegeCode, ticket, patch) {
  const request = await getCertificateRequest(collegeCode, ticket);
  if (!request) return null;
  request.status = patch.status;
  request.remarks = String(patch.remarks || "").slice(0, 1000);
  request.updatedAt = new Date().toISOString();
  await saveCertificateRequest(request);
  return request;
}

export async function clearCertificateAuth(collegeCode, phone) {
  return deleteStudentAuth(collegeCode, phone);
}

export { REQUEST_TYPES, SESSION_TTL_MS, LOCKOUT_MS };
