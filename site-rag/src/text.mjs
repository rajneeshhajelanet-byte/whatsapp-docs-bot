// Text cleanup, chunking, hashing and the student-data guard. No Worker APIs, so it is unit-testable in Node.

export async function sha256Hex(input) {
  const data = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Rough token count (about 4 characters per token for English; conservative for Devanagari). */
export const estimateTokens = (text) => Math.ceil(text.length / 4);

/** Trim every line, collapse runs of spaces and blank lines, drop junk-only lines and repeats. */
export function normalizeText(input) {
  const lines = String(input || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[  -​  　﻿]/g, " ")
    .replace(/\u0000/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim());
  const out = [];
  for (const line of lines) {
    if (/^[-|•·*>»«]*$/.test(line)) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    if (line === out[out.length - 1]) continue;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Remove lines that are site-wide template text (menus/footers that survived the HTML cleanup). */
export function removeLines(text, boilerplate) {
  if (!boilerplate?.size) return text;
  return normalizeText(text.split("\n").filter((line) => !boilerplate.has(line.trim())).join("\n"));
}

/** Lines that appear in every one of the sample pages: template text, not page content. */
export function commonLines(texts) {
  if (texts.length < 2) return new Set();
  const sets = texts.map((t) => new Set(t.split("\n").map((l) => l.trim()).filter((l) => l.length > 1)));
  return new Set([...sets[0]].filter((line) => sets.every((set) => set.has(line))));
}

function tailWords(text, maxChars) {
  if (text.length <= maxChars) return text;
  const slice = text.slice(-maxChars);
  const space = slice.search(/\s/);
  return (space >= 0 ? slice.slice(space + 1) : slice).trim();
}

function splitLong(unit, maxTokens) {
  if (estimateTokens(unit) <= maxTokens) return [unit];
  const maxChars = maxTokens * 4;
  const out = [];
  const sentences = unit.split(/(?<=[.!?।])\s+/);
  for (const sentence of sentences) {
    if (estimateTokens(sentence) <= maxTokens) {
      out.push(sentence);
      continue;
    }
    let buf = "";
    for (let word of sentence.split(/\s+/)) {
      while (word.length > maxChars) {
        if (buf) out.push(buf);
        buf = "";
        out.push(word.slice(0, maxChars));
        word = word.slice(maxChars);
      }
      if (buf && buf.length + 1 + word.length > maxChars) {
        out.push(buf);
        buf = "";
      }
      buf = buf ? `${buf} ${word}` : word;
    }
    if (buf) out.push(buf);
  }
  return out;
}

/**
 * Split text into ~maxTokens chunks along line/paragraph/sentence boundaries. Each chunk after the
 * first starts with the last ~overlapTokens of the previous one, so facts cut at a boundary survive.
 */
export function chunkText(text, { maxTokens = 500, overlapTokens = 60 } = {}) {
  const units = String(text || "")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => splitLong(line, maxTokens));
  const chunks = [];
  let current = [];
  let currentTokens = 0;
  let overlapUnits = 0; // leading units of `current` that are overlap, not new text
  for (const unit of units) {
    const tokens = estimateTokens(unit) + 1;
    if (currentTokens + tokens > maxTokens && current.length > overlapUnits) {
      const chunk = current.join("\n");
      chunks.push(chunk);
      const overlap = tailWords(chunk, overlapTokens * 4);
      current = overlap ? [overlap] : [];
      currentTokens = overlap ? estimateTokens(overlap) + 1 : 0;
      overlapUnits = current.length;
    }
    current.push(unit);
    currentTokens += tokens;
  }
  if (current.length > overlapUnits) chunks.push(current.join("\n"));
  return chunks;
}

const STUDENT_MARKERS = [
  /\broll\s*(no|number)\b/i,
  /\bseat\s*(no|number)\b/i,
  /\bprn\b/i,
  /\benrol+ment\s*(no|number)\b/i,
  /\bregistration\s*(no|number)\b/i,
  /\bsgpa\b/i,
  /\bcgpa\b/i,
  /\bdate\s+of\s+birth\b|\bd\.?o\.?b\b/i,
  /\bmother'?s\s+name\b/i,
  /\bmarks\s+obtained\b/i,
  /\bmerit\s+(no|number|list)\b/i,
  /\bapplication\s+(id|no|number)\b/i,
];

/**
 * A reason string when the text looks like per-student records (result sheets, merit lists,
 * admit cards), else null. Such documents are skipped and listed in the run report.
 */
export function studentDataReason(text) {
  const markers = STUDENT_MARKERS.filter((re) => re.test(text)).length;
  const ids = (text.match(/\b(?=[A-Z0-9]*\d)[A-Z0-9]{8,16}\b/g) || []).length;
  if (markers >= 2 && ids >= 10) return `student record markers (${markers}) with ${ids} ID-like numbers`;
  if (markers >= 1 && ids >= 40) return `student record marker with ${ids} ID-like numbers`;
  return null;
}
