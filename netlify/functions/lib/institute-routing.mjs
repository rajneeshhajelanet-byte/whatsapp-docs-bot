export function parseInstituteCode(message, institutes) {
  const knownCodes = Object.keys(institutes).sort((a, b) => b.length - a.length);
  const escapedCodes = knownCodes.map((code) => code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escapedCodes.length === 0) return null;
  const match = new RegExp(`(^|[^A-Za-z0-9])(${escapedCodes.join("|")})(?=$|[^A-Za-z0-9])`, "i")
    .exec(message);
  if (!match) return null;

  const code = match[2].toUpperCase();
  const before = message.slice(0, match.index);
  const after = message.slice(match.index + match[0].length);
  const question = `${before}${after}`
    .replace(/^[\s,.:;!-]+|[\s,.:;!-]+$/g, "")
    .replace(/([,.:;!?])(?:\s*[,.:;!?])+/g, "$1")
    .trim();
  return {
    code,
    question,
  };
}

/**
 * Which college a message belongs to. The college comes ONLY from server-side mappings:
 *   1. an admin-set mapping for the sender's phone number (source "admin"),
 *   2. the WhatsApp business number the message arrived on, if it belongs to one college,
 *   3. the sender's stored mapping (made once, when an unmapped number first sent a code).
 * Text the user types never changes an existing mapping. A typed code is used only to link a
 * number that has no mapping yet (QR poster / first message). Typing another college's code
 * returns `blockedCode` so the caller can explain the number is linked elsewhere.
 *
 * Returns { code, question, linked, blockedCode } or null when the number has no mapping
 * (the caller must ask for the college code and must not search anything).
 */
export function resolveInstituteSelection(message, institutes, senderMapping, businessNumberCode, { allowLinking = true } = {}) {
  const known = (code) => Boolean(code) && Object.hasOwn(institutes, code);
  const text = String(message || "").trim();
  let mapped = null;
  if (senderMapping?.source === "admin" && known(senderMapping.code)) mapped = senderMapping.code;
  else if (known(businessNumberCode)) mapped = businessNumberCode;
  else if (known(senderMapping?.code)) mapped = senderMapping.code;

  const typed = parseInstituteCode(text, institutes);
  if (mapped) {
    if (typed && typed.code !== mapped) {
      return { code: mapped, question: text, linked: false, blockedCode: typed.code };
    }
    return { code: mapped, question: typed ? typed.question : text, linked: false, blockedCode: null };
  }
  if (typed && allowLinking) return { code: typed.code, question: typed.question, linked: true, blockedCode: null };
  return null;
}

export const parseInstitutePrefix = parseInstituteCode;
