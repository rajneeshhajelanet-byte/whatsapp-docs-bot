export function parseInstitutePrefix(message, institutes) {
  const match = message.match(/^\s*([A-Za-z0-9]{2,12})(?:\s+|$)/);
  if (!match) return null;

  const code = match[1].toUpperCase();
  if (!Object.hasOwn(institutes, code)) return null;
  return {
    code,
    question: message.slice(match[0].length).trim(),
  };
}

export function resolveInstituteSelection(message, institutes, currentCode) {
  const prefixed = parseInstitutePrefix(message, institutes);
  if (prefixed) {
    return {
      code: prefixed.code,
      question: prefixed.question,
      switched: prefixed.code !== currentCode,
    };
  }
  if (currentCode && Object.hasOwn(institutes, currentCode)) {
    return { code: currentCode, question: message.trim(), switched: false };
  }
  return null;
}
