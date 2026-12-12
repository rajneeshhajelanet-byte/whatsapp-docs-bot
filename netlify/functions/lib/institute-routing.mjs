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

export function resolveInstituteSelection(message, institutes, currentCode, phoneMappedCode) {
  const explicit = parseInstituteCode(message, institutes);
  if (explicit) {
    return {
      code: explicit.code,
      question: explicit.question,
      switched: explicit.code !== currentCode,
    };
  }
  if (phoneMappedCode && Object.hasOwn(institutes, phoneMappedCode)) {
    return {
      code: phoneMappedCode,
      question: message.trim(),
      switched: phoneMappedCode !== currentCode,
    };
  }
  if (currentCode && Object.hasOwn(institutes, currentCode)) {
    return { code: currentCode, question: message.trim(), switched: false };
  }
  return null;
}

export const parseInstitutePrefix = parseInstituteCode;
