// Approval workflow shared by the admin page and WhatsApp: approve/reject, the coordinator's
// "waiting for approval" queue, the WhatsApp record summary, and staff notifications.

import {
  appendAuditLog,
  getAuditRecord,
  getAuditUser,
  getWhatsAppState,
  listAuditEvidence,
  listAuditRecords,
  recordTitle,
  saveAuditEvidence,
  saveAuditRecord,
  setWhatsAppState,
} from "./accreditation-store.mjs";
import { DATE_FIELD, RECORD_TYPE_LABELS, TITLE_FIELD } from "./accreditation-ai.mjs";
import { getInstituteRegistry } from "./data.mjs";
import { runWithWhatsAppPhoneNumberId, sendWhatsAppTemplate, sendWhatsAppTextMessage } from "./whatsapp-send.mjs";

export const DONE_REPLY = "Done, sent to NAAC coordinator for approval.";
const WINDOW_MS = 23.5 * 60 * 60 * 1000; // stay inside WhatsApp's 24-hour free-form window

export function adminReviewLink() {
  const base = (process.env.PUBLIC_SITE_URL || process.env.URL || "").replace(/\/$/, "");
  return `${base}/admin.html#audit-review`;
}

/** A record is waiting for the coordinator when staff confirmed it, or a person/AI upload created it. */
export function isAwaitingApproval(record) {
  if (record.supersededBy) return false;
  if (record.status === "staff_confirmed") return true;
  // WhatsApp drafts the staff member has not confirmed yet are still with the staff member.
  return record.status === "pending" && record.source !== "whatsapp";
}

export async function listAwaitingApproval(collegeCode) {
  return (await listAuditRecords(collegeCode, { status: "pending,staff_confirmed" }))
    .filter(isAwaitingApproval)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

// ---- summary text

function formatDate(iso) {
  const match = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(iso || "");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${Number(match[3])} ${months[Number(match[2]) - 1]} ${match[1]}`;
}

const humanize = (field) => field.replace(/_/g, " ").replace(/\b\w/, (c) => c.toUpperCase());
const COUNT_LABELS = { participants_count: "Students", respondents: "Respondents", responses_count: "Responses", appeared: "Appeared", intake: "Intake" };

export function evidenceFolderLabel(record) {
  const year = String(record.academicYear || "").replace(/^(\d{4})-\d{2}(\d{2})$/, "$1-$2");
  const clean = (value) => String(value || "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  return ["NAAC Evidence", clean(year) || "unsorted", record.entityType, clean(recordTitle(record)) || "untitled"].join("/");
}

function describeEvidence(items) {
  const photos = items.filter((item) => String(item.mimeType).startsWith("image/")).length;
  const pdfs = items.filter((item) => item.mimeType === "application/pdf").length;
  const others = items.length - photos - pdfs;
  const parts = [];
  if (photos) parts.push(`${photos} photo${photos > 1 ? "s" : ""}`);
  if (pdfs) parts.push(`${pdfs} PDF${pdfs > 1 ? "s" : ""}`);
  if (others) parts.push(`${others} file${others > 1 ? "s" : ""}`);
  return parts.join(", ");
}

/**
 * "Event: AI Workshop | Date: 19 Dec 2026 | Students: 60 | Evidence: 1 photo attached | Saved to: ..."
 * Only files that really uploaded are counted; "Saved to" appears only if at least one did.
 * Fields the AI was unsure about are marked with (?).
 */
export function recordSummaryText(record, uploadedEvidence = []) {
  const uncertain = new Set(record.uncertainFields || []);
  const mark = (field, text) => (uncertain.has(field) ? `${text} (?)` : text);
  const data = record.data || {};
  const titleField = TITLE_FIELD[record.entityType];
  const dateField = DATE_FIELD[record.entityType];
  const parts = [mark(titleField, `${RECORD_TYPE_LABELS[record.entityType] || humanize(record.entityType)}: ${data[titleField] || "(no title)"}`)];
  if (dateField) parts.push(mark(dateField, `Date: ${data[dateField] ? formatDate(data[dateField]) : "(missing)"}`));
  let extra = 0;
  for (const [field, value] of Object.entries(data)) {
    if (field === titleField || field === dateField || value === "" || value === null || value === undefined) continue;
    if (extra >= 3) break;
    parts.push(mark(field, `${COUNT_LABELS[field] || humanize(field)}: ${value}`));
    extra += 1;
  }
  const uploaded = uploadedEvidence.filter((item) => item.uploadStatus !== "failed");
  if (uploaded.length) {
    parts.push(`Evidence: ${describeEvidence(uploaded)} attached`);
    parts.push(`Saved to: ${uploaded[0].path || evidenceFolderLabel(record)}`);
  } else {
    parts.push("Evidence: none yet (you can send a photo or PDF)");
  }
  const lines = [parts.join(" | ")];
  if (record.duplicateOf?.length) lines.push("Note: this looks similar to a record that already exists. The coordinator will check it.");
  if (uncertain.size) lines.push("(?) = please check this value.");
  lines.push("Reply YES to confirm, or tell me what to change.");
  return lines.join("\n");
}

export function shortRecordLine(record) {
  const data = record.data || {};
  const date = data[DATE_FIELD[record.entityType]];
  return `${RECORD_TYPE_LABELS[record.entityType] || record.entityType}: ${recordTitle(record)}${date ? ` (${formatDate(date)})` : ""}${record.createdBy ? ` – ${record.createdBy}` : ""}`;
}

// ---- WhatsApp delivery (free-form inside 24 h, template outside)

export async function noteInboundMessage(phone) {
  await setWhatsAppState("inbound", phone, { at: Date.now() });
}

async function phoneNumberIdFor(collegeCode) {
  try {
    const registry = await getInstituteRegistry();
    const entry = Object.entries(registry.phoneNumberIds || {}).find(([, code]) => code === collegeCode);
    return entry?.[0] || process.env.PHONE_NUMBER_ID;
  } catch {
    return process.env.PHONE_NUMBER_ID;
  }
}

/**
 * Message a staff member or coordinator who may not have written in the last 24 hours.
 * Uses the template when outside the window (if one is configured), else a free-form message.
 */
export async function notifyWhatsApp(collegeCode, phoneInput, text, template) {
  const phone = String(phoneInput || "").replace(/\D/g, "");
  if (!phone) return false;
  const last = await getWhatsAppState("inbound", phone).catch(() => null);
  const inWindow = last?.at && Date.now() - last.at < WINDOW_MS;
  return runWithWhatsAppPhoneNumberId(await phoneNumberIdFor(collegeCode), async () => {
    try {
      if (!inWindow && template?.name) {
        if (await sendWhatsAppTemplate(phone, template.name, template.params || [])) return true;
      }
      return await sendWhatsAppTextMessage(phone, text);
    } catch (error) {
      console.error("WhatsApp notification failed", error.message);
      return false;
    }
  });
}

async function notifyCreator(collegeCode, record, decision, note) {
  const phone = record.createdByPhone || (record.createdBy ? (await getAuditUser(record.createdBy))?.phone : "");
  if (!phone) return false;
  const title = recordTitle(record);
  const text = decision === "approved"
    ? `✅ Your record "${title}" was approved by the NAAC coordinator.`
    : `❌ Your record "${title}" was rejected by the NAAC coordinator.${note ? ` Reason: ${note}` : ""} You can send it again with the corrections.`;
  return notifyWhatsApp(collegeCode, phone, text, process.env.WA_TEMPLATE_RECORD_DECISION
    ? { name: process.env.WA_TEMPLATE_RECORD_DECISION, params: [title, decision, note || "-"] }
    : null);
}

// ---- decisions

export async function approveRecord(collegeCode, record, actor) {
  if (!["pending", "staff_confirmed"].includes(record.status)) throw new Error(`This record is already ${record.status.replace("_", " ")}.`);
  if (record.previousVersionId) {
    const previous = await getAuditRecord(collegeCode, record.previousVersionId);
    if (previous?.status === "approved") {
      previous.supersededBy = record.id;
      previous.updatedAt = new Date().toISOString();
      await saveAuditRecord(previous);
    }
  }
  const now = new Date().toISOString();
  const approved = await saveAuditRecord({ ...record, status: "approved", approvedBy: actor, approvedAt: now, updatedAt: now }) || record;
  // The record's own uploaded evidence is approved with it (it was reviewed side by side).
  for (const item of await listAuditEvidence(collegeCode, { recordId: record.id })) {
    if (item.status === "pending" && item.uploadStatus !== "failed") {
      await saveAuditEvidence({ ...item, status: "approved", reviewedBy: actor, reviewedAt: now }, null);
    }
  }
  await appendAuditLog({ collegeCode, actor, action: "approve-audit-record", recordId: record.id });
  await notifyCreator(collegeCode, approved, "approved");
  return approved;
}

export async function rejectRecord(collegeCode, record, actor, reason = "") {
  if (!["pending", "staff_confirmed"].includes(record.status)) throw new Error(`This record is already ${record.status.replace("_", " ")}.`);
  const now = new Date().toISOString();
  const note = String(reason || "").trim().slice(0, 300);
  const rejected = await saveAuditRecord({ ...record, status: "rejected", rejectedBy: actor, rejectedAt: now, rejectionReason: note, updatedAt: now }) || record;
  await appendAuditLog({ collegeCode, actor, action: "reject-audit-record", recordId: record.id });
  await notifyCreator(collegeCode, rejected, "rejected", note);
  return rejected;
}

// ---- coordinator list (APPROVE ALL / APPROVE 3 refer to the last list shown)

export async function rememberCoordinatorList(phone, records) {
  await setWhatsAppState("coordinator", phone, { ids: records.slice(0, 50).map((r) => r.id), shownAt: Date.now() });
}

export function coordinatorListText(records, collegeName) {
  if (!records.length) return `No records are waiting for approval${collegeName ? ` at ${collegeName}` : ""}.`;
  const shown = records.slice(0, 10);
  return [
    `📋 ${records.length} record${records.length > 1 ? "s" : ""} waiting for approval${collegeName ? ` (${collegeName})` : ""}:`,
    ...shown.map((record, index) => `${index + 1}. ${shortRecordLine(record)}${record.duplicateOf?.length ? " ⚠️ possible duplicate" : ""}`),
    ...(records.length > shown.length ? [`…and ${records.length - shown.length} more on the admin page.`] : []),
    "",
    "Reply APPROVE ALL, APPROVE 3, or REJECT 3 <reason>.",
    `Review with files: ${adminReviewLink()}`,
  ].join("\n");
}
