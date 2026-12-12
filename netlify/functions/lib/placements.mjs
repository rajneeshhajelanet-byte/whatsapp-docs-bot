import {
  getStudentAuth,
  getStudentsByPhone,
  listPlacementNotices,
  normalizeStudentPhone,
  saveStudentAuth,
} from "./college-services-store.mjs";
import { getActiveVerifiedStudent } from "./certificate-requests.mjs";

const SESSION_TTL_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 3;

const COPY = {
  en: {
    consent: "To show college placement information, we will use your roll number and date of birth only to verify your student record. Do you consent?",
    yes: "I consent",
    no: "No thanks",
    declined: "No problem. Your details were not used to access placement information.",
    roll: "Enter your roll number.",
    dob: "Enter your date of birth as YYYY-MM-DD.",
    wrong: "Those details did not match a student record linked to this WhatsApp number. Please check and try again.",
    locked: "Too many verification attempts. Please try again in 30 minutes or contact the college office.",
    expired: "Your verification session expired. Send “placements” to start again.",
    unregistered: "This number is not registered with the college. Please contact the office.",
    unavailable: "Placement information is currently unavailable. Please contact the college office.",
    none: "There are no active placement notices right now. Please check with the placement office.",
    choose: "Choose a placement notice.",
    details: "Choose a notice to view details.",
    notFound: "That placement notice is no longer available. Send “placements” to see the current list.",
    deadline: "Application deadline",
    link: "Apply",
    button: "Choose notice",
    section: "Placements",
  },
  hi: {
    consent: "कॉलेज की प्लेसमेंट जानकारी दिखाने के लिए आपका रोल नंबर और जन्मतिथि केवल छात्र रिकॉर्ड सत्यापित करने हेतु उपयोग होंगे। क्या आप सहमति देते हैं?",
    yes: "सहमति है",
    no: "नहीं",
    declined: "ठीक है। प्लेसमेंट जानकारी के लिए आपकी जानकारी का उपयोग नहीं किया गया।",
    roll: "अपना रोल नंबर लिखें।",
    dob: "जन्मतिथि YYYY-MM-DD में लिखें।",
    wrong: "ये जानकारी इस WhatsApp नंबर से जुड़े छात्र रिकॉर्ड से मेल नहीं खाती। कृपया जांचकर फिर कोशिश करें।",
    locked: "कई गलत कोशिशें हुई हैं। 30 मिनट बाद फिर कोशिश करें या कॉलेज कार्यालय से संपर्क करें।",
    expired: "आपका सत्यापन सत्र समाप्त हो गया है। फिर शुरू करने के लिए “placements” भेजें।",
    unregistered: "यह नंबर कॉलेज में पंजीकृत नहीं है। कृपया कार्यालय से संपर्क करें।",
    unavailable: "प्लेसमेंट जानकारी अभी उपलब्ध नहीं है। कृपया कॉलेज कार्यालय से संपर्क करें।",
    none: "अभी कोई सक्रिय प्लेसमेंट सूचना नहीं है। कृपया प्लेसमेंट कार्यालय से पूछें।",
    choose: "प्लेसमेंट सूचना चुनें।",
    details: "जानकारी देखने के लिए सूचना चुनें।",
    notFound: "यह प्लेसमेंट सूचना अब उपलब्ध नहीं है। मौजूदा सूची के लिए “placements” भेजें।",
    deadline: "आवेदन की अंतिम तारीख",
    link: "आवेदन करें",
    button: "सूचना चुनें",
    section: "प्लेसमेंट",
  },
  hinglish: {
    consent: "College placement information dikhane ke liye roll number aur date of birth sirf student record verify karne ke kaam aayenge. Kya aap consent dete hain?",
    yes: "Haan, consent",
    no: "Nahi",
    declined: "Theek hai. Placement information ke liye aapki details use nahi hui.",
    roll: "Apna roll number bhejein.",
    dob: "Date of birth YYYY-MM-DD format mein bhejein.",
    wrong: "Yeh details is WhatsApp number se linked student record se match nahi hui. Check karke phir try karein.",
    locked: "Bahut attempts ho gaye. 30 minute baad try karein ya college office se contact karein.",
    expired: "Aapka verification session expire ho gaya. Dobara shuru karne ke liye “placements” bhejein.",
    unregistered: "Yeh number college mein registered nahi hai. College office se contact karein.",
    unavailable: "Placement information abhi available nahi hai. College office se contact karein.",
    none: "Abhi koi active placement notice nahi hai. Placement office se check karein.",
    choose: "Placement notice choose karein.",
    details: "Details dekhne ke liye notice choose karein.",
    notFound: "Yeh placement notice ab available nahi hai. Current list ke liye “placements” bhejein.",
    deadline: "Application deadline",
    link: "Apply",
    button: "Choose notice",
    section: "Placements",
  },
};

function copy(language) {
  return COPY[language] || COPY.en;
}

function consentReply(language) {
  const text = copy(language);
  return {
    text: text.consent,
    interactive: {
      type: "button",
      options: [
        { id: "placements:consent:yes", title: text.yes },
        { id: "placements:consent:no", title: text.no },
      ],
    },
  };
}

async function noticeMenu(collegeCode, language, offset = 0) {
  const notices = (await listPlacementNotices(collegeCode))
    .filter((notice) => notice.enabled !== false && (!notice.deadline || notice.deadline >= new Date().toISOString().slice(0, 10)));
  if (!notices.length) return { text: copy(language).none };
  const pageSize = 9;
  const safeOffset = Number.isInteger(offset) && offset >= 0 && offset < notices.length
    ? Math.floor(offset / pageSize) * pageSize
    : 0;
  const options = notices.slice(safeOffset, safeOffset + pageSize).map((notice) => ({
    id: `placements:notice:${notice.id}`,
    title: `${notice.company} - ${notice.role}`.slice(0, 24),
  }));
  if (safeOffset + pageSize < notices.length) {
    options.push({
      id: `placements:more:${safeOffset + pageSize}`,
      title: language === "hi" ? "और सूचनाएँ" : "More notices",
    });
  }
  return {
    text: copy(language).choose,
    interactive: {
      type: "list",
      options,
      buttonTitle: copy(language).button,
      sectionTitle: copy(language).section,
    },
  };
}

function noticeDetails(notice, language) {
  const text = copy(language);
  const eligibilityLabel = language === "hi" ? "पात्रता" : "Eligibility";
  const lines = [
    `${notice.company} — ${notice.role}`,
    `${eligibilityLabel}: ${notice.eligibility}`,
  ];
  if (notice.deadline) lines.push(`${text.deadline}: ${notice.deadline}`);
  if (notice.applicationUrl) lines.push(`${text.link}: ${notice.applicationUrl}`);
  return { text: lines.join("\n") };
}

function isIntent(input, replyId) {
  return replyId === "services:placements" ||
    /\b(placements?|placement notices?|job openings?)\b/iu.test(input);
}

export async function handlePlacementMessage({
  collegeCode,
  phone,
  text,
  replyId = "",
  enabled = false,
  certificateEnabled = false,
  scholarshipsEnabled = false,
  language = "en",
  now = Date.now(),
}) {
  const normalizedPhone = normalizeStudentPhone(phone);
  if (!normalizedPhone) return null;
  const input = String(text || "").trim();
  const auth = (await getStudentAuth(collegeCode, normalizedPhone)) || {};
  const flow = auth.flow;
  const isFlow = flow?.service === "placements";
  const noticeId = replyId.startsWith("placements:notice:")
    ? replyId.slice("placements:notice:".length)
    : "";
  const more = replyId.match(/^placements:more:(\d+)$/u);
  const intent = isIntent(input, replyId);
  const serviceMenu = /^(menu|services)$/iu.test(input);
  if (!isFlow && !noticeId && !more && !intent &&
    !(serviceMenu && (enabled || certificateEnabled || scholarshipsEnabled))) return null;

  if (!isFlow && !noticeId && !more && serviceMenu) {
    const labels = {
      en: ["Certificate requests", "Scholarships", "Placements", "Choose a college service."],
      hi: ["सर्टिफिकेट अनुरोध", "छात्रवृत्ति", "प्लेसमेंट", "कॉलेज सेवा चुनें।"],
      hinglish: ["Certificate requests", "Scholarships", "Placements", "College service choose karein."],
    }[language] || ["Certificate requests", "Scholarships", "Placements", "Choose a college service."];
    const options = [];
    if (certificateEnabled) options.push({ id: "services:certificate", title: labels[0] });
    if (scholarshipsEnabled) options.push({ id: "services:scholarship", title: labels[1] });
    if (enabled) options.push({ id: "services:placements", title: labels[2] });
    return {
      text: labels[3],
      interactive: { type: "list", options, buttonTitle: "View services", sectionTitle: "Services" },
    };
  }

  if (auth.blockedUntil > now) return { text: copy(flow?.language || language).locked };
  if (!enabled) {
    if (isFlow) {
      auth.flow = null;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
    }
    return { text: copy(language).unavailable };
  }
  if (isFlow && now - new Date(flow.updatedAt).getTime() > 30 * 60 * 1000) {
    auth.flow = null;
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return { text: copy(flow.language).expired };
  }

  if (isFlow && flow.stage === "placementConsent") {
    if (replyId === "placements:consent:no" || /^(no|nahi|nahin|नहीं)$/iu.test(input)) {
      auth.flow = null;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return { text: copy(flow.language).declined };
    }
    if (replyId !== "placements:consent:yes" && !/^(yes|y|haan|ha|हाँ|सहमति है)$/iu.test(input)) {
      return consentReply(flow.language);
    }
    flow.consentedAt = new Date(now).toISOString();
    if (await getActiveVerifiedStudent(collegeCode, normalizedPhone, now)) {
      auth.flow = null;
      auth.session.consentedAt = flow.consentedAt;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return noticeMenu(collegeCode, flow.language);
    }
    if (!(await getStudentsByPhone(collegeCode, normalizedPhone)).length) {
      auth.flow = null;
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return { text: copy(flow.language).unregistered };
    }
    auth.flow = { ...flow, stage: "placementRoll", updatedAt: new Date(now).toISOString() };
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return { text: copy(flow.language).roll };
  }

  if (isFlow && flow.stage === "placementRoll") {
    const rollNo = input.replace(/\s+/g, "").toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9/-]{1,39}$/u.test(rollNo)) return { text: copy(flow.language).roll };
    auth.flow = { ...flow, stage: "placementDob", rollNo, updatedAt: new Date(now).toISOString() };
    await saveStudentAuth(collegeCode, normalizedPhone, auth);
    return { text: copy(flow.language).dob };
  }

  if (isFlow && flow.stage === "placementDob") {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(input)) return { text: copy(flow.language).dob };
    const student = (await getStudentsByPhone(collegeCode, normalizedPhone))
      .find((candidate) => candidate.rollNo === flow.rollNo && candidate.dob === input);
    if (!student) {
      auth.failedAttempts = (auth.failedAttempts || 0) + 1;
      auth.flow = null;
      if (auth.failedAttempts >= MAX_ATTEMPTS) {
        auth.failedAttempts = 0;
        auth.blockedUntil = now + LOCKOUT_MS;
        await saveStudentAuth(collegeCode, normalizedPhone, auth);
        return { text: copy(flow.language).locked };
      }
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return { text: `${copy(flow.language).wrong} ${MAX_ATTEMPTS - auth.failedAttempts} attempt(s) remaining.` };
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
    return noticeMenu(collegeCode, flow.language);
  }

  if (noticeId || more) {
    if (!(await getActiveVerifiedStudent(collegeCode, normalizedPhone, now))) {
      auth.flow = {
        service: "placements",
        stage: "placementConsent",
        language,
        updatedAt: new Date(now).toISOString(),
      };
      await saveStudentAuth(collegeCode, normalizedPhone, auth);
      return consentReply(language);
    }
    if (more) return noticeMenu(collegeCode, language, Number(more[1]));
    const notice = (await listPlacementNotices(collegeCode))
      .find((item) => item.id === noticeId && item.enabled !== false);
    return notice ? noticeDetails(notice, language) : { text: copy(language).notFound };
  }

  if (!(await getActiveVerifiedStudent(collegeCode, normalizedPhone, now)) &&
    !(await getStudentsByPhone(collegeCode, normalizedPhone)).length) {
    return { text: copy(language).unregistered };
  }
  auth.flow = {
    service: "placements",
    stage: "placementConsent",
    language,
    updatedAt: new Date(now).toISOString(),
  };
  await saveStudentAuth(collegeCode, normalizedPhone, auth);
  return consentReply(language);
}
