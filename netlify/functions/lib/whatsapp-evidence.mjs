// Accreditation on WhatsApp.
//   Staff (role "staff"): send a photo / PDF / Word / Excel / voice note with a caption. The AI fills
//   a pending record; the bot replies with a summary. Plain-word corrections change only that field.
//   YES -> "staff_confirmed" (still not approved). The chat stays linked to the record for 24 hours.
//   Coordinator (role "iqac_coordinator"): PENDING, APPROVE ALL, APPROVE 3, REJECT 3 <reason>.
// Files go to the college's own storage; the bot never says "saved" unless the upload succeeded.

import crypto from "node:crypto";
import exifr from "exifr";
import {
  appendAuditLog,
  deleteAuditEvidence,
  deleteAuditRecord,
  deleteWhatsAppState,
  EvidenceUploadError,
  getAuditRecord,
  getWhatsAppState,
  listAuditEvidence,
  listAuditRecords,
  saveAuditEvidence,
  saveAuditRecord,
  setWhatsAppState,
} from "./accreditation-store.mjs";
import { validateAuditRecord } from "./accreditation-model.mjs";
import {
  academicYearForDate,
  DATE_FIELD,
  fillRecordWithAi,
  findDuplicates,
  isCancel,
  isYes,
  missingEssentials,
  parseCorrection,
  parseEssentialAnswer,
  TITLE_FIELD,
} from "./accreditation-ai.mjs";
import {
  approveRecord,
  coordinatorListText,
  DONE_REPLY,
  listAwaitingApproval,
  recordSummaryText,
  rejectRecord,
  rememberCoordinatorList,
} from "./accreditation-review.mjs";
import { MAX_VOICE_SECONDS, transcribeVoiceNote } from "./voice-notes.mjs";
import { getInstitutes } from "./data.mjs";
import { flowUserFor, NOT_STAFF_FILE_REPLY, resolveStaffSender } from "./staff-members.mjs";

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const SESSION_MS = 24 * 60 * 60 * 1000;
const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v23.0";
export const EVIDENCE_TYPES = new Map([
  ["application/pdf", ".pdf"],
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
]);

const ASK = {
  title: "What is the name of this event or record? (for example: AI Workshop)",
  date: "What was the date? (for example: 19 Dec 2026)",
};
const UPLOAD_FAILED = (name, error) =>
  `⚠️ I could not save "${name}" to the college storage (${error}). Please send the file again.`;

async function readLimited(response) {
  const size = Number(response.headers.get("content-length") || 0);
  if (size > MAX_MEDIA_BYTES) throw new Error("Evidence exceeds the 10 MB limit.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Media download returned no content.");
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_MEDIA_BYTES) {
      await reader.cancel();
      throw new Error("Evidence exceeds the 10 MB limit.");
    }
    chunks.push(Buffer.from(value));
  }
  if (!total) throw new Error("Evidence file is empty.");
  return Buffer.concat(chunks, total);
}

async function extractExif(mimeType, bytes) {
  if (!mimeType.startsWith("image/")) return {};
  try {
    const metadata = await exifr.parse(bytes, { pick: ["DateTimeOriginal", "CreateDate", "GPSLatitude", "GPSLongitude"] }) || {};
    const gps = await exifr.gps(bytes);
    const capturedDate = metadata?.DateTimeOriginal || metadata?.CreateDate;
    return {
      ...(capturedDate instanceof Date && !Number.isNaN(capturedDate.getTime()) ? { capturedAt: capturedDate.toISOString() } : {}),
      ...(Number.isFinite(gps?.latitude) ? { latitude: gps.latitude } : {}),
      ...(Number.isFinite(gps?.longitude) ? { longitude: gps.longitude } : {}),
    };
  } catch (error) {
    console.warn("WhatsApp evidence EXIF could not be read.", error.message);
    return {};
  }
}

function safeFilename(filename, caption, extension) {
  const value = String(filename || caption || "whatsapp-evidence")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .replace(/\.[^.]+$/, "")
    .slice(0, 100);
  return `${value || "whatsapp-evidence"}${extension}`;
}

export async function isStaffSender(sender) {
  return Boolean(await resolveStaffSender(sender));
}

export async function fetchWhatsAppMedia(mediaId, declaredMimeType) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) throw new Error("WhatsApp media credentials are not configured.");
  const metadataResponse = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(mediaId)}`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) },
  );
  if (!metadataResponse.ok) throw new Error(`WhatsApp media metadata request failed (${metadataResponse.status}).`);
  const metadata = await metadataResponse.json();
  if (Number(metadata.file_size) > MAX_MEDIA_BYTES) throw new Error("Evidence exceeds the 10 MB limit.");
  const downloadUrl = new URL(metadata.url);
  if (downloadUrl.protocol !== "https:" ||
    !(downloadUrl.hostname === "lookaside.fbsbx.com" || downloadUrl.hostname.endsWith(".fbcdn.net"))) {
    throw new Error("WhatsApp returned an untrusted media download URL.");
  }
  const mediaResponse = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!mediaResponse.ok) throw new Error(`WhatsApp media download failed (${mediaResponse.status}).`);
  const bytes = await readLimited(mediaResponse);
  const metadataMimeType = String(metadata.mime_type || "").split(";")[0].toLowerCase();
  const mimeType = EVIDENCE_TYPES.has(metadataMimeType) ? metadataMimeType : declaredMimeType;
  if (!EVIDENCE_TYPES.has(mimeType)) throw new Error("Only PDF, Word, Excel, JPEG, PNG and WebP evidence is accepted.");
  return { bytes, mimeType };
}

// ---- session (24 h link between this chat and one record)

async function getSession(phone) {
  const session = await getWhatsAppState("staff", phone);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    await deleteWhatsAppState("staff", phone);
    return null;
  }
  return session;
}

const saveSession = (phone, session) => setWhatsAppState("staff", phone, session);
const endSession = (phone) => deleteWhatsAppState("staff", phone);

function mediaFromMessage(message) {
  const media = message.type === "image" ? message.image : message.type === "document" ? message.document : null;
  if (!media?.id) return null;
  return {
    id: media.id,
    mimeType: String(media.mime_type || "").split(";")[0].toLowerCase(),
    filename: media.filename || "",
    caption: String(media.caption || "").trim(),
  };
}

async function downloadAll(mediaList) {
  const files = [];
  for (const media of mediaList) {
    const { bytes, mimeType } = await fetchWhatsAppMedia(media.id, media.mimeType);
    files.push({ ...media, bytes, mimeType, name: safeFilename(media.filename, media.caption, EVIDENCE_TYPES.get(mimeType)) });
  }
  return files;
}

/** Upload one file for a record. Returns { ok, evidence } or { ok:false, error }. */
async function uploadEvidence(record, file, user) {
  const evidence = {
    id: crypto.randomUUID(),
    collegeCode: user.collegeCode,
    college_code: user.collegeCode,
    recordId: record.id,
    record_id: record.id,
    academicYear: record.academicYear,
    academic_year: record.academicYear,
    evidenceType: `${record.entityType}-evidence`,
    evidence_type: `${record.entityType}-evidence`,
    originalFilename: file.name,
    mimeType: file.mimeType,
    size: file.bytes.byteLength,
    sha256: crypto.createHash("sha256").update(file.bytes).digest("hex"),
    createdBy: user.username,
    created_by: user.username,
    createdAt: new Date().toISOString(),
    source: "whatsapp",
    status: "pending",
    containsStudentPersonalData: true,
    exif: await extractExif(file.mimeType, file.bytes),
  };
  try {
    return { ok: true, evidence: await saveAuditEvidence(evidence, file.bytes, { record }) };
  } catch (error) {
    if (!(error instanceof EvidenceUploadError)) throw error;
    console.error("WhatsApp evidence upload failed", user.collegeCode, error.message);
    // The staff member will resend; do not keep a failed placeholder for this chat upload.
    await deleteAuditEvidence(user.collegeCode, evidence.id).catch(() => {});
    return { ok: false, error: error.message };
  }
}

async function uploadedEvidenceFor(record) {
  return (await listAuditEvidence(record.collegeCode, { recordId: record.id })).filter((item) => item.uploadStatus !== "failed");
}

/** Upload files, update the record's evidence list, reply with failures + the summary. */
async function attachFiles(record, files, user, reply) {
  const ok = [];
  for (const file of files) {
    const result = await uploadEvidence(record, file, user);
    if (result.ok) ok.push(result.evidence.id);
    else await reply(UPLOAD_FAILED(file.name, result.error));
  }
  if (ok.length) {
    record.evidenceIds = [...new Set([...(record.evidenceIds || []), ...ok])];
    record.updatedAt = new Date().toISOString();
    record = await saveAuditRecord(record) || record;
    await appendAuditLog({ collegeCode: user.collegeCode, actor: user.username, action: "whatsapp-evidence-upload", recordId: record.id, count: ok.length });
  }
  return record;
}

/** Create the pending record (title and date known), upload files, send the summary. */
async function createRecord(draft, files, user, phone, reply) {
  const now = new Date().toISOString();
  const dateValue = draft.data[DATE_FIELD[draft.entityType]];
  let record = validateAuditRecord({
    id: crypto.randomUUID(),
    collegeCode: user.collegeCode,
    academicYear: draft.academicYear || academicYearForDate(dateValue),
    entityType: draft.entityType,
    data: draft.data,
    uncertainFields: draft.uncertainFields || [],
    source: "whatsapp",
    sourceCaption: String(draft.caption || "").slice(0, 1000),
    submittedBy: { name: user.name || user.username, phone: user.phone },
    createdBy: user.username,
    createdByPhone: phone,
    status: "pending",
    evidenceIds: [],
    createdAt: now,
    updatedAt: now,
  });
  const sha256 = files.map((file) => crypto.createHash("sha256").update(file.bytes).digest("hex"));
  const duplicates = findDuplicates(record, await listAuditRecords(user.collegeCode, { entityType: record.entityType }), {
    evidence: sha256.length ? await listAuditEvidence(user.collegeCode) : [],
    sha256,
  });
  if (duplicates.length) record.duplicateOf = duplicates;
  record = await saveAuditRecord(record) || record;
  await appendAuditLog({ collegeCode: user.collegeCode, actor: user.username, action: "whatsapp-create-audit-record", recordId: record.id, submittedBy: record.submittedBy });
  record = await attachFiles(record, files, user, reply);
  await saveSession(phone, { recordId: record.id, collegeCode: user.collegeCode, expiresAt: Date.now() + SESSION_MS });
  await reply(recordSummaryText(record, await uploadedEvidenceFor(record)));
}

/** Start from a caption and/or files: AI fills, ask for missing title/date, else create. */
async function startRecord({ caption, media }, user, phone, reply) {
  let files = [];
  try {
    files = await downloadAll(media);
  } catch (error) {
    console.error("WhatsApp evidence download failed", error.message);
    await reply("I could not download that file from WhatsApp. Please send a PDF, Word, Excel file or photo under 10 MB again.");
    return;
  }
  let draft;
  try {
    draft = await fillRecordWithAi({ files, caption });
  } catch (error) {
    console.error("Accreditation AI fill failed", error.message);
    await reply("I could not read that right now. Please send it again with a short caption, for example: AI Workshop, 19 Dec 2026, 60 students.");
    return;
  }
  draft.caption = caption;
  if (draft.missing.length) {
    // Ask one short question before saving anything. The files are fetched again afterwards.
    await saveSession(phone, {
      awaiting: draft.missing[0], draft, media, collegeCode: user.collegeCode, expiresAt: Date.now() + SESSION_MS,
    });
    await reply(ASK[draft.missing[0]]);
    return;
  }
  await createRecord(draft, files, user, phone, reply);
}

async function answerQuestion(session, text, user, phone, reply) {
  if (isCancel(text)) {
    await endSession(phone);
    await reply("Cancelled. Nothing was saved.");
    return true;
  }
  const value = await parseEssentialAnswer(session.awaiting, text, session.draft.entityType);
  if (!value) {
    await reply(ASK[session.awaiting]);
    return true;
  }
  const field = session.awaiting === "title" ? TITLE_FIELD[session.draft.entityType] : DATE_FIELD[session.draft.entityType];
  session.draft.data[field] = value;
  session.draft.uncertainFields = (session.draft.uncertainFields || []).filter((name) => name !== field);
  if (session.awaiting === "date") session.draft.academicYear = academicYearForDate(value);
  const missing = missingEssentials(session.draft.entityType, session.draft.data);
  if (missing.length) {
    await saveSession(phone, { ...session, awaiting: missing[0] });
    await reply(ASK[missing[0]]);
    return true;
  }
  let files = [];
  try {
    files = await downloadAll(session.media || []);
  } catch (error) {
    console.error("WhatsApp evidence re-download failed", error.message);
    await reply("I could not get your file again from WhatsApp. I will save the details; please send the file again.");
  }
  await createRecord(session.draft, files, user, phone, reply);
  return true;
}

async function handleStaffText(text, session, user, phone, reply) {
  if (session.awaiting) return answerQuestion(session, text, user, phone, reply);
  const record = await getAuditRecord(user.collegeCode, session.recordId);
  if (!record || record.status !== "pending") {
    await endSession(phone);
    return false;
  }
  if (isYes(text)) {
    const now = new Date().toISOString();
    await saveAuditRecord({ ...record, status: "staff_confirmed", confirmedBy: user.username, confirmedAt: now, updatedAt: now });
    await appendAuditLog({ collegeCode: user.collegeCode, actor: user.username, action: "whatsapp-confirm-audit-record", recordId: record.id });
    await endSession(phone);
    await reply(DONE_REPLY);
    return true;
  }
  if (isCancel(text)) {
    for (const item of await listAuditEvidence(user.collegeCode, { recordId: record.id })) {
      await deleteAuditEvidence(user.collegeCode, item.id);
    }
    await deleteAuditRecord(user.collegeCode, record.id);
    await appendAuditLog({ collegeCode: user.collegeCode, actor: user.username, action: "whatsapp-cancel-audit-record", recordId: record.id });
    await endSession(phone);
    await reply("Cancelled. The record and its files were removed.");
    return true;
  }
  let changes = {};
  try {
    changes = await parseCorrection(text, record);
  } catch (error) {
    console.error("Correction parse failed", error.message);
  }
  if (!Object.keys(changes).length) {
    if (text.includes("?")) return false; // a question for the chatbot, not a correction
    await reply("I did not understand the change. Tell me what to change, for example: date is 20 Dec 2026, or students 75.\nReply YES to confirm.");
    return true;
  }
  const updated = {
    ...record,
    data: { ...record.data, ...changes },
    uncertainFields: (record.uncertainFields || []).filter((field) => !(field in changes)),
    updatedAt: new Date().toISOString(),
  };
  const dateField = DATE_FIELD[record.entityType];
  if (dateField && changes[dateField]) updated.academicYear = academicYearForDate(changes[dateField]);
  const saved = await saveAuditRecord(updated) || updated;
  await appendAuditLog({ collegeCode: user.collegeCode, actor: user.username, action: "whatsapp-correct-audit-record", recordId: record.id, fields: Object.keys(changes) });
  await reply(recordSummaryText(saved, await uploadedEvidenceFor(saved)));
  return true;
}

/** A photo captioned "Sports Day" while the chat is linked to "AI Workshop" starts a new record. */
function captionIsAnotherRecord(caption, record) {
  if (!caption) return false;
  if (/^\s*new\b/i.test(caption)) return true;
  const words = (text) => new Set(String(text || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
  const title = words(record.data?.[TITLE_FIELD[record.entityType]]);
  const given = words(caption);
  if (!title.size || !given.size) return false;
  return ![...given].some((word) => title.has(word));
}

async function handleStaff(message, user, phone, reply) {
  const session = await getSession(phone);

  if (message.type === "audio") {
    const result = message.audio?.id ? await transcribeVoiceNote(message.audio.id) : { ok: false, reason: "failed" };
    if (!result.ok) {
      await reply(result.reason === "too-long"
        ? `Your voice note is longer than ${MAX_VOICE_SECONDS} seconds. Please send a shorter one, or type the details.`
        : "Sorry, I could not understand. Please type the details.");
      return true;
    }
    console.log("Staff voice note transcript", user.collegeCode, result.text);
    await reply(`You said: ${result.text}`);
    if (session) {
      if (!(await handleStaffText(result.text, session, user, phone, reply))) {
        await startRecord({ caption: result.text, media: [] }, user, phone, reply);
      }
      return true;
    }
    await startRecord({ caption: result.text, media: [] }, user, phone, reply);
    return true;
  }

  const media = mediaFromMessage(message);
  if (media) {
    if (!EVIDENCE_TYPES.has(media.mimeType)) {
      await reply("Only PDF, Word (.docx), Excel (.xlsx), JPEG, PNG or WebP files can be added as evidence.");
      return true;
    }
    if (session?.awaiting) {
      // Still collecting the title/date: keep the extra file with the draft.
      await saveSession(phone, { ...session, media: [...(session.media || []), media].slice(0, 10) });
      await reply(ASK[session.awaiting]);
      return true;
    }
    if (session) {
      const record = await getAuditRecord(user.collegeCode, session.recordId);
      if (record?.status === "pending" && !captionIsAnotherRecord(media.caption, record)) {
        let files;
        try {
          files = await downloadAll([media]);
        } catch (error) {
          console.error("WhatsApp evidence download failed", error.message);
          await reply("I could not download that file from WhatsApp. Please send it again (under 10 MB).");
          return true;
        }
        const updated = await attachFiles(record, files, user, reply);
        await reply(recordSummaryText(updated, await uploadedEvidenceFor(updated)));
        return true;
      }
      await endSession(phone);
    }
    await startRecord({ caption: media.caption, media: [media] }, user, phone, reply);
    return true;
  }

  if (message.type === "text" && session) {
    return handleStaffText(String(message.text?.body || "").trim(), session, user, phone, reply);
  }
  return false;
}

async function handleCoordinator(message, user, phone, reply) {
  if (message.type !== "text") return false;
  const text = String(message.text?.body || "").trim();
  const code = user.collegeCode;
  const collegeName = (await getInstitutes())[code] || code;
  const showList = async () => {
    const waiting = await listAwaitingApproval(code);
    await rememberCoordinatorList(phone, waiting);
    await reply(coordinatorListText(waiting, collegeName));
  };

  if (/^(pending|list|records|show)$/i.test(text)) {
    await showList();
    return true;
  }
  const approveAll = /^approve\s+all$/i.test(text);
  const approveSome = text.match(/^approve\s+(\d+(?:\s*(?:,|and|\s)\s*\d+)*)$/i);
  const reject = text.match(/^reject\s+(\d+)\s*[:,-]?\s*(.*)$/i);
  if (!approveAll && !approveSome && !reject) return false;

  const state = await getWhatsAppState("coordinator", phone);
  if (!state?.ids?.length || Date.now() - state.shownAt > 7 * 24 * 60 * 60 * 1000) {
    await reply("Here is the current list first, so the numbers are clear:");
    await showList();
    return true;
  }
  const pick = (n) => state.ids[n - 1];
  const targets = approveAll ? state.ids
    : approveSome ? approveSome[1].split(/\s*(?:,|and|\s)\s*/).map(Number).map(pick)
      : [pick(Number(reject[1]))];
  if (targets.some((id) => !id)) {
    await reply(`Please use a number from the list (1–${state.ids.length}). Reply PENDING to see it again.`);
    return true;
  }

  const done = [];
  const skipped = [];
  for (const id of [...new Set(targets)]) {
    const record = await getAuditRecord(code, id);
    if (!record || !["pending", "staff_confirmed"].includes(record.status)) {
      skipped.push(id);
      continue;
    }
    if (reject) await rejectRecord(code, record, user.username, reject[2]);
    else await approveRecord(code, record, user.username);
    done.push(record);
  }
  const verb = reject ? "Rejected" : "Approved";
  const lines = [`${verb} ${done.length} record${done.length === 1 ? "" : "s"}.${done.length ? " The staff members were notified." : ""}`];
  if (skipped.length) lines.push(`${skipped.length} already decided or removed, skipped.`);
  const remaining = await listAwaitingApproval(code);
  await rememberCoordinatorList(phone, remaining);
  if (remaining.length) lines.push("", coordinatorListText(remaining, collegeName));
  await reply(lines.join("\n"));
  return true;
}

/**
 * Handle a WhatsApp message from a registered staff member or coordinator.
 * Returns true when handled; false lets the normal chatbot answer (e.g. an ordinary question).
 */
export async function handleAccreditationWhatsApp(message, user, phone, reply) {
  if (user.role === "staff") return handleStaff(message, user, phone, reply);
  // The NAAC coordinator can approve AND, like staff, send files to create records.
  if (user.role === "iqac_coordinator") {
    return (await handleCoordinator(message, user, phone, reply)) || handleStaff(message, user, phone, reply);
  }
  return false;
}

/** Kept for callers of the old API. Only active staff_members may send files. */
export async function receiveWhatsAppEvidence(message, sender) {
  const member = await resolveStaffSender(sender);
  if (!member) return { reply: NOT_STAFF_FILE_REPLY };
  const replies = [];
  await handleStaff(message, flowUserFor(member), sender, async (text) => replies.push(text));
  return { reply: replies.join("\n\n") };
}
