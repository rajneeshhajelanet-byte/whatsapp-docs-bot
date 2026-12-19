// Gemini fills accreditation records from documents, photos and staff captions. The AI only ever
// proposes: every record it fills is saved as "pending" and must be confirmed/approved by people.

import ExcelJS from "exceljs";
import mammoth from "mammoth";
import { AUDIT_RECORD_FIELDS, AUDIT_RECORD_TYPES } from "./accreditation-model.mjs";

const GEMINI_MODEL = process.env.GEMINI_EXTRACT_MODEL || process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const MAX_TEXT_CHARS = 30_000;

export const AI_FILE_TYPES = new Map([
  ["application/pdf", "pdf"],
  ["image/jpeg", "image"],
  ["image/png", "image"],
  ["image/webp", "image"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["text/csv", "text"],
  ["text/plain", "text"],
]);

export const RECORD_TYPE_LABELS = {
  academic_year: "Academic year", programs: "Programme", students: "Student", results: "Result",
  placements: "Placement", higher_studies: "Higher studies", faculty: "Faculty", events: "Event",
  research_projects: "Research project", patents: "Patent", mous: "MoU", infrastructure: "Infrastructure",
  finances: "Finance", extension_activities: "Extension activity", awards: "Award",
  best_practices: "Best practice", feedback_surveys: "Feedback survey",
};

/** The record's main title field and date field, per record type. */
export const TITLE_FIELD = {
  academic_year: "title", programs: "program_name", students: "student_record_id", results: "program_code",
  placements: "company", higher_studies: "institution", faculty: "name", events: "title",
  research_projects: "title", patents: "title", mous: "partner", infrastructure: "name", finances: "category",
  extension_activities: "title", awards: "title", best_practices: "title", feedback_surveys: "survey_name",
};
export const DATE_FIELD = {
  academic_year: "start_date", placements: "placement_date", higher_studies: "start_date", events: "date",
  patents: "grant_date", mous: "start_date", finances: "expenditure_date", extension_activities: "date",
  awards: "award_date",
};

function cellText(value) {
  if (value && typeof value === "object") {
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    if ("text" in value) return value.text;
    if ("result" in value) return value.result;
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join("");
    return "";
  }
  return value ?? "";
}

/**
 * Turn one file into Gemini input parts. PDFs and images go to Gemini directly (it OCRs scanned
 * pages and photos); Word and Excel are converted to text here.
 */
export async function fileToParts({ name, mimeType, bytes }) {
  const kind = AI_FILE_TYPES.get(mimeType);
  if (!kind) throw new Error(`${name}: only PDF, Word (.docx), Excel (.xlsx), CSV and images are supported.`);
  if (kind === "pdf" || kind === "image") {
    return [{ text: `FILE: ${name}` }, { inlineData: { mimeType, data: Buffer.from(bytes).toString("base64") } }];
  }
  let text = "";
  if (kind === "docx") {
    text = (await mammoth.extractRawText({ buffer: Buffer.from(bytes) })).value;
  } else if (kind === "xlsx") {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(bytes));
    const lines = [];
    workbook.eachSheet((sheet) => {
      lines.push(`# Sheet: ${sheet.name}`);
      sheet.eachRow((row) => lines.push(row.values.slice(1).map((v) => String(cellText(v)).trim()).join(" | ")));
    });
    text = lines.join("\n");
  } else {
    text = Buffer.from(bytes).toString("utf8");
  }
  text = text.replace(/\u0000/g, "").trim();
  if (!text) throw new Error(`${name}: no readable text was found.`);
  return [{ text: `FILE: ${name}\n${text.slice(0, MAX_TEXT_CHARS)}` }];
}

async function geminiJson(parts, { maxOutputTokens = 1200 } = {}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured.");
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: { temperature: 0.1, maxOutputTokens, responseMimeType: "application/json" },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    console.error("Gemini extraction error", response.status, (await response.text()).slice(0, 300));
    throw new Error("The AI could not read this file right now. Please retry.");
  }
  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("") || "";
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new Error("The AI reply could not be read. Please retry.");
  }
}

/** 2026-12-19 -> 2026-2027 (Indian academic year starts in June). */
export function academicYearForDate(isoDate) {
  const match = String(isoDate || "").match(/^(\d{4})-(\d{2})/);
  const now = new Date();
  const year = match ? Number(match[1]) : now.getFullYear();
  const month = match ? Number(match[2]) : now.getMonth() + 1;
  const start = month >= 6 ? year : year - 1;
  return `${start}-${start + 1}`;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** Parse common date replies without the AI: 19 Dec 2026, Dec 19, 19/12/2026, 2026-12-19, today, yesterday. */
export function parseDateText(text, today = new Date()) {
  const value = String(text || "").trim().toLowerCase();
  const iso = (y, m, d) => {
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null;
  };
  if (/\b(today|aaj)\b/.test(value)) return today.toISOString().slice(0, 10);
  if (/\b(yesterday|kal)\b/.test(value)) return new Date(today.getTime() - 86_400_000).toISOString().slice(0, 10);
  let m = value.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = value.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/);
  if (m) return iso(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
  m = value.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3})[a-z]*\.?,?\s*(\d{4})?\b/);
  if (m && MONTHS[m[2]]) return iso(m[3] ? +m[3] : today.getFullYear(), MONTHS[m[2]], +m[1]);
  m = value.match(/\b([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?\b/);
  if (m && MONTHS[m[1]]) return iso(m[3] ? +m[3] : today.getFullYear(), MONTHS[m[1]], +m[2]);
  return null;
}

function cleanFields(entityType, data) {
  const allowed = AUDIT_RECORD_FIELDS[entityType] || [];
  const out = {};
  for (const field of allowed) {
    const value = data?.[field];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "number" || typeof value === "boolean") out[field] = value;
    else out[field] = String(value).slice(0, 1000).trim();
  }
  const dateField = DATE_FIELD[entityType];
  if (dateField && out[dateField] && !/^\d{4}-\d{2}-\d{2}$/.test(out[dateField])) {
    const parsed = parseDateText(out[dateField]);
    if (parsed) out[dateField] = parsed;
    else delete out[dateField];
  }
  return out;
}

function schemaText() {
  return AUDIT_RECORD_TYPES.map((type) => `- ${type}: ${AUDIT_RECORD_FIELDS[type].join(", ")}`).join("\n");
}

/**
 * Ask Gemini which record type this is and fill its fields.
 * Returns { entityType, academicYear, data, uncertainFields, missing } — never saves anything.
 */
export async function fillRecordWithAi({ files = [], caption = "", hintType = "" }) {
  const fileParts = [];
  for (const file of files) fileParts.push(...await fileToParts(file));
  const prompt = `You fill accreditation (NAAC/NBA) records for an Indian college from the evidence below.
Pick ONE record type and fill only its fields. Record types and fields:
${schemaText()}

Rules:
- Use only facts visible in the files or the staff caption. Never invent values. Leave unknown fields out.
- Dates as YYYY-MM-DD. Counts and amounts as plain numbers.
- "uncertainFields": every field you guessed, inferred, or read from blurry/handwritten text.
- "academicYear": YYYY-YYYY (Indian academic year, June to May) if you can tell, else "".
${hintType ? `- The uploader says this is probably: ${hintType}.\n` : ""}Reply with JSON only:
{"entityType": "...", "academicYear": "", "data": {"field": "value"}, "uncertainFields": ["field"]}
${caption ? `\nSTAFF CAPTION: ${caption.slice(0, 2000)}` : ""}`;
  const result = await geminiJson([{ text: prompt }, ...fileParts]);
  const entityType = AUDIT_RECORD_TYPES.includes(result?.entityType)
    ? result.entityType
    : (AUDIT_RECORD_TYPES.includes(hintType) ? hintType : "events");
  const data = cleanFields(entityType, result?.data);
  const dateValue = data[DATE_FIELD[entityType]];
  const academicYear = /^\d{4}-\d{4}$/.test(result?.academicYear || "") &&
    Number(result.academicYear.slice(5)) === Number(result.academicYear.slice(0, 4)) + 1
    ? result.academicYear
    : academicYearForDate(dateValue);
  const uncertainFields = [...new Set((Array.isArray(result?.uncertainFields) ? result.uncertainFields : [])
    .filter((field) => (AUDIT_RECORD_FIELDS[entityType] || []).includes(field)))];
  if (!result?.entityType || result.entityType !== entityType) uncertainFields.push("entityType");
  return { entityType, academicYear, data, uncertainFields, missing: missingEssentials(entityType, data) };
}

/** Title and date are needed before a WhatsApp record is saved. */
export function missingEssentials(entityType, data) {
  const missing = [];
  if (!data?.[TITLE_FIELD[entityType]]) missing.push("title");
  if (DATE_FIELD[entityType] && !data?.[DATE_FIELD[entityType]]) missing.push("date");
  return missing;
}

const YES = /^\s*(yes|y|yes\.|yess|ok yes|confirm|confirmed|correct|haan?|ha|ho|hoy|हाँ|हां|हो|होय)\s*[.!👍]*\s*$/iu;
const CANCEL = /^\s*(cancel|delete|discard|radd|रद्द)\s*[.!]*\s*$/iu;
export const isYes = (text) => YES.test(String(text || ""));
export const isCancel = (text) => CANCEL.test(String(text || ""));

const NUMBER_FIELD_WORDS = [
  [/\b(students?|participants?|attendees?|people|count)\b/i, ["participants_count", "respondents", "responses_count", "appeared", "intake"]],
];

/**
 * A plain-words correction ("date is 20 Dec", "students 75", "title: AI Bootcamp") -> { field: value }.
 * Simple patterns first; Gemini only when they do not match. Only fields of this record type.
 */
export async function parseCorrection(text, record) {
  const fields = AUDIT_RECORD_FIELDS[record.entityType] || [];
  const value = String(text || "").trim();
  const changes = {};

  const dateField = DATE_FIELD[record.entityType];
  const dateMatch = value.match(/^\s*(?:the\s+)?date\s*(?:is|was|=|:|should be|to)?\s*(.+)$/i);
  if (dateField && dateMatch) {
    const parsed = parseDateText(dateMatch[1]);
    if (parsed) return { [dateField]: parsed };
  }
  const titleField = TITLE_FIELD[record.entityType];
  const titleMatch = value.match(/^\s*(?:the\s+)?(?:title|name|event)\s*(?:is|=|:|should be|to)\s*(.+)$/i);
  if (titleMatch && titleField) return { [titleField]: titleMatch[1].trim().slice(0, 200) };
  for (const [pattern, candidates] of NUMBER_FIELD_WORDS) {
    const field = candidates.find((name) => fields.includes(name));
    const number = value.match(/(\d[\d,]*)/);
    if (field && pattern.test(value) && number && value.length < 60) {
      changes[field] = Number(number[1].replace(/,/g, ""));
      return changes;
    }
  }
  const direct = value.match(/^\s*([a-z_ ]{2,40})\s*(?:is|=|:)\s*(.+)$/i);
  if (direct) {
    const field = direct[1].trim().toLowerCase().replace(/\s+/g, "_");
    if (fields.includes(field)) return { [field]: direct[2].trim().slice(0, 1000) };
  }

  const result = await geminiJson([{ text: `A college staff member is correcting an accreditation record on WhatsApp.
Record type: ${record.entityType}. Allowed fields: ${fields.join(", ")}.
Current values: ${JSON.stringify(record.data)}
Their message: ${JSON.stringify(value.slice(0, 500))}
Return JSON {"changes": {"field": "new value"}} with ONLY the fields they asked to change (dates as YYYY-MM-DD, counts as numbers).
If the message is not a correction, return {"changes": {}}.` }], { maxOutputTokens: 300 });
  return cleanFields(record.entityType, result?.changes || {});
}

/** Answer to "What is the event title?" / "What was the date?" */
export async function parseEssentialAnswer(missing, text, entityType) {
  const value = String(text || "").trim();
  if (missing === "date") {
    const parsed = parseDateText(value);
    if (parsed) return parsed;
    const result = await geminiJson([{ text: `Convert this reply to a date (YYYY-MM-DD). Today is ${new Date().toISOString().slice(0, 10)}.
Reply: ${JSON.stringify(value.slice(0, 200))}
Return {"date": "YYYY-MM-DD"} or {"date": ""} if it is not a date.` }], { maxOutputTokens: 60 });
    return /^\d{4}-\d{2}-\d{2}$/.test(result?.date || "") ? result.date : null;
  }
  const title = value.replace(/^(title|name|event)\s*(is|:|-)\s*/i, "").trim();
  return title.length >= 2 ? title.slice(0, 200) : null;
}

// ---- duplicates

const words = (text) => new Set(String(text || "").toLowerCase().normalize("NFKD")
  .replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((word) => word.length > 1));

function similarity(a, b) {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let common = 0;
  for (const word of x) if (y.has(word)) common += 1;
  return common / (x.size + y.size - common);
}

/**
 * Possible duplicates of `record` among `existing` records of the same college: same type and
 * year with a very similar title, or a similar title on the same date. Also files with the same
 * SHA-256 already attached elsewhere.
 */
export function findDuplicates(record, existing, { evidence = [], sha256 = [] } = {}) {
  const titleField = TITLE_FIELD[record.entityType];
  const dateField = DATE_FIELD[record.entityType];
  const title = record.data?.[titleField];
  const ids = new Set();
  for (const other of existing) {
    if (other.id === record.id || other.entityType !== record.entityType || other.status === "rejected" || other.supersededBy) continue;
    const score = similarity(title, other.data?.[titleField]);
    const sameDate = dateField && record.data?.[dateField] && record.data[dateField] === other.data?.[dateField];
    if ((other.academicYear === record.academicYear && score >= 0.8) || (sameDate && score >= 0.5)) ids.add(other.id);
  }
  const hashes = new Set(sha256.filter(Boolean));
  for (const item of evidence) {
    if (item.recordId && item.recordId !== record.id && hashes.has(item.sha256)) ids.add(item.recordId);
  }
  return [...ids];
}
