import crypto from "node:crypto";
import ExcelJS from "exceljs";
import exifr from "exifr";
import { getAdminSession } from "./lib/data.mjs";
import {
  appendAuditLog,
  deleteAuditRecord,
  getAuditEvidence,
  getAuditEvidenceFile,
  getAuditExportFile,
  getAuditRecord,
  getAuditUser,
  getFramework,
  getFrameworkAsset,
  listAuditEvidence,
  listAuditExports,
  listAuditLog,
  listAuditRecords,
  listFrameworks,
  saveAuditEvidence,
  saveAuditRecord,
  saveFramework,
  saveFrameworkAsset,
  accreditationUsesWorker,
  EvidenceUploadError,
  getAuditEvidenceLink,
  getEvidenceStorageConfig,
  getMigrationState,
  setEvidenceStorageConfig,
  testEvidenceStorage,
} from "./lib/accreditation-store.mjs";
import { accreditationRemoteConfigured, remoteCall } from "./lib/accreditation-remote.mjs";
import { AI_FILE_TYPES, fillRecordWithAi, findDuplicates, missingEssentials, TITLE_FIELD, DATE_FIELD } from "./lib/accreditation-ai.mjs";
import { approveRecord, isAwaitingApproval, rejectRecord } from "./lib/accreditation-review.mjs";
import { startMigration } from "./lib/accreditation-migration.mjs";
import { notifyWhatsApp } from "./lib/accreditation-review.mjs";
import { listStaffMembers, removeStaffMember, saveStaffMember, setStaffActive } from "./lib/staff-members.mjs";
import { getInstitutes } from "./lib/data.mjs";
import {
  normalizeAcademicYear,
  validateAuditRecord,
  AUDIT_RECORD_TYPES,
  AUDIT_RECORD_FIELDS,
} from "./lib/accreditation-model.mjs";
import { calculateReadiness, generateAccreditationExports, seedStarterFrameworks, validateFramework } from "./lib/accreditation-service.mjs";

const SESSION_COOKIE = "admin_session";
const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;
const MAX_TEMPLATE_BYTES = 4 * 1024 * 1024;
const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
const ALLOWED_EVIDENCE_TYPES = new Map([
  ["application/pdf", ".pdf"],
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
  ["text/csv", ".csv"],
]);
const STORAGE_ADMIN_ROLES = new Set(["super_admin", "college_admin"]);
// Institute admins manage who may use WhatsApp for accreditation (super admin: any institute).
const STAFF_ADMIN_ROLES = new Set(["super_admin", "college_admin"]);
// Kept from the existing record when an editor saves it (AI/WhatsApp provenance + review hints).
const RECORD_META_FIELDS = ["submittedBy", "source", "sourceCaption", "sourceFile", "createdByPhone", "duplicateOf", "confirmedBy", "confirmedAt"];

function failedUploadResponse(error, extra = {}) {
  return jsonResponse({ error: `The file was not saved: ${error.message}`, uploadFailed: true, evidence: error.evidence, ...extra }, 502);
}
const EDITOR_ROLES = new Set(["super_admin", "college_admin", "iqac_coordinator"]);
const VIEW_ROLES = new Set([...EDITOR_ROLES, "viewer"]);

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function cookieValue(request) {
  const cookieHeader = request.headers.get("cookie") || "";
  const item = cookieHeader.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  return item ? decodeURIComponent(item.slice(SESSION_COOKIE.length + 1)) : null;
}

async function authenticate(request) {
  const token = cookieValue(request);
  if (!token) return null;
  const session = await getAdminSession(token);
  return session ? { ...session, token } : null;
}

function canAccessCollege(session, code) {
  return session.role === "super_admin" || session.collegeCode === code;
}

function isEditor(session) {
  return EDITOR_ROLES.has(session.role);
}

function selectedCollege(session, requested) {
  const requestedCode = String(requested || "").toUpperCase();
  const sessionCode = String(session.collegeCode || "").toUpperCase();
  if (session.role !== "super_admin" && requestedCode && requestedCode !== sessionCode) return "";
  const code = session.role === "super_admin" ? requestedCode : sessionCode;
  if (!/^[A-Z0-9]{2,12}$/.test(code) || !canAccessCollege(session, code)) return "";
  return code;
}

async function readJson(request) {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) return null;
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function decodeBase64(value, maxBytes) {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes * 4 / 3) + 8 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error("File data is invalid or exceeds the size limit.");
  }
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.byteLength > maxBytes) throw new Error("File is empty or exceeds the size limit.");
  return bytes;
}

function cleanFilename(value, extension) {
  const base = String(value || "evidence")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .slice(0, 100);
  const name = base.replace(/\.[^.]+$/, "") || "evidence";
  return `${name}${extension}`;
}

async function exifMetadata(mimeType, bytes) {
  if (!mimeType.startsWith("image/")) return {};
  try {
    const metadata = await exifr.parse(bytes, {
      pick: ["DateTimeOriginal", "CreateDate", "GPSLatitude", "GPSLongitude"],
    }) || {};
    const gps = await exifr.gps(bytes);
    const date = metadata.DateTimeOriginal || metadata.CreateDate;
    return {
      ...(date instanceof Date && !Number.isNaN(date.getTime()) ? { capturedAt: date.toISOString() } : {}),
      ...(Number.isFinite(gps?.latitude ?? metadata.latitude) ? { latitude: gps?.latitude ?? metadata.latitude } : {}),
      ...(Number.isFinite(gps?.longitude ?? metadata.longitude) ? { longitude: gps?.longitude ?? metadata.longitude } : {}),
    };
  } catch (error) {
    console.warn("Evidence EXIF metadata could not be read.", error.message);
    return {};
  }
}

function publicEvidenceMetadata(evidence) {
  return evidence;
}

async function requireCollege(request, session, body) {
  const code = selectedCollege(session, body?.collegeCode || new URL(request.url).searchParams.get("collegeCode"));
  if (!code) throw new Error("A valid college scope is required.");
  return code;
}

function readCellValue(value) {
  if (value && typeof value === "object") {
    if ("text" in value) return value.text;
    if ("result" in value) return value.result;
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return "";
  }
  return value;
}

async function importWorkbook(bytes, collegeCode, username) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const worksheet = workbook.worksheets[0];
  if (!worksheet || worksheet.rowCount < 2) throw new Error("Workbook needs a header row and at least one data row.");
  const headers = worksheet.getRow(1).values.slice(1).map((value) =>
    String(readCellValue(value) || "").trim().toLowerCase().replace(/[\s-]+/g, "_"));
  const typeIndex = headers.indexOf("entity_type");
  const yearIndex = headers.indexOf("academic_year");
  if (typeIndex < 0 || yearIndex < 0) throw new Error("Excel headers must include entity_type and academic_year.");
  if (worksheet.rowCount > 1001) throw new Error("A bulk import may contain at most 1,000 data rows.");
  const created = [];
  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const rowValues = worksheet.getRow(rowNumber).values.slice(1).map(readCellValue);
    if (rowValues.every((value) => value === null || value === undefined || value === "")) continue;
    const entityType = String(rowValues[typeIndex] || "");
    if (!AUDIT_RECORD_TYPES.includes(entityType)) throw new Error(`Row ${rowNumber} has an unsupported entity_type.`);
    const data = {};
    headers.forEach((header, index) => {
      if (header && !["entity_type", "academic_year", "college_code", "status", "created_by"].includes(header)) {
        data[header] = rowValues[index] ?? null;
      }
    });
    const record = validateAuditRecord({
      id: crypto.randomUUID(),
      collegeCode,
      academicYear: normalizeAcademicYear(String(rowValues[yearIndex] || "")),
      entityType,
      data,
      createdBy: username,
      status: "pending",
      evidenceIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await saveAuditRecord(record);
    created.push(record);
  }
  return created;
}

export default async (request) => {
  const url = new URL(request.url);
  const action = url.searchParams.get("action");
  if (!["GET", "POST"].includes(request.method)) {
    return jsonResponse({ error: "Method not allowed." }, 405, { Allow: "GET, POST" });
  }
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) {
    return jsonResponse({ error: "Request origin not allowed." }, 403);
  }
  const session = await authenticate(request);
  if (!session) return jsonResponse({ error: "Sign in to continue." }, 401);

  try {
    if (action === "frameworks" && request.method === "GET") {
      return jsonResponse({ frameworks: await seedStarterFrameworks() });
    }

    if (action === "record-schema" && request.method === "GET") {
      return jsonResponse({ entityTypes: AUDIT_RECORD_TYPES, fields: AUDIT_RECORD_FIELDS });
    }

    if (action === "frameworks" && request.method === "POST") {
      if (session.role !== "super_admin") return jsonResponse({ error: "Super admin access required." }, 403);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const previous = await getFramework(`${String(body.code || "").toLowerCase()}-${String(body.version || "").toLowerCase()}`);
      const framework = validateFramework({
        ...body,
        template: body.template || previous?.template,
        createdBy: previous?.createdBy || session.username,
        createdAt: previous?.createdAt || new Date().toISOString(),
      });
      if (body.templateFile) {
        const bytes = decodeBase64(body.templateFile.base64, MAX_TEMPLATE_BYTES);
        if (!String(body.templateFile.name || "").toLowerCase().endsWith(".xlsx")) {
          return jsonResponse({ error: "Framework templates must be .xlsx files." }, 415);
        }
        const filename = cleanFilename(body.templateFile.name, ".xlsx");
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(bytes);
        await saveFrameworkAsset(
          framework.id,
          filename,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          bytes,
        );
        framework.template = { name: filename, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
      } else if (framework.template?.name && body.sourceFrameworkId && body.sourceFrameworkId !== framework.id) {
        const existingTemplate = await getFrameworkAsset(body.sourceFrameworkId, framework.template.name);
        if (!existingTemplate) return jsonResponse({ error: "The previous version template is missing; upload it again." }, 404);
        await saveFrameworkAsset(
          framework.id,
          framework.template.name,
          framework.template.mimeType,
          existingTemplate,
        );
      }
      await saveFramework(framework);
      await appendAuditLog({
        actor: session.username,
        action: previous ? "update-framework-mapping" : "create-framework-version",
        frameworkId: framework.id,
      });
      return jsonResponse({ framework });
    }

    if (action === "records" && request.method === "GET") {
      if (!VIEW_ROLES.has(session.role)) return jsonResponse({ error: "Read access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const records = await listAuditRecords(code, {
        entityType: url.searchParams.get("entityType") || "",
        academicYear: url.searchParams.get("academicYear") || "",
        status: url.searchParams.get("status") || "",
      });
      return jsonResponse({ records });
    }

    if (action === "records" && request.method === "POST") {
      if (!isEditor(session)) return jsonResponse({ error: "Read-only access." }, 403);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      const existing = body.id ? await getAuditRecord(code, body.id) : null;
      if (body.action === "approve") {
        if (!existing) return jsonResponse({ error: "Record not found." }, 404);
        return jsonResponse({ record: await approveRecord(code, existing, session.username) });
      }
      if (body.action === "reject") {
        if (!existing) return jsonResponse({ error: "Record not found." }, 404);
        return jsonResponse({ record: await rejectRecord(code, existing, session.username, body.reason) });
      }
      if (body.action === "delete") {
        if (!existing) return jsonResponse({ error: "Record not found." }, 404);
        if (existing.status === "approved") return jsonResponse({ error: "Approved records cannot be deleted; create a corrected pending version." }, 409);
        await deleteAuditRecord(code, existing.id);
        await appendAuditLog({ collegeCode: code, actor: session.username, action: "delete-pending-audit-record", recordId: existing.id });
        return jsonResponse({ ok: true });
      }
      const kept = existing && existing.status !== "approved"
        ? Object.fromEntries(RECORD_META_FIELDS.filter((field) => existing[field] !== undefined).map((field) => [field, existing[field]]))
        : {};
      // A field the editor changed or confirmed is no longer "uncertain".
      const uncertainFields = existing && existing.status !== "approved"
        ? (existing.uncertainFields || []).filter((field) => field !== "entityType" && body.data?.[field] === existing.data?.[field] && !(body.confirmedFields || []).includes(field))
        : [];
      const record = validateAuditRecord({
        ...kept,
        ...body,
        uncertainFields,
        id: existing?.status === "approved" || !existing ? crypto.randomUUID() : existing.id,
        collegeCode: code,
        createdBy: existing?.createdBy || session.username,
        submittedBy: kept.submittedBy || existing?.submittedBy || { name: session.username, phone: "" },
        // Editing keeps a staff-confirmed record in the coordinator's queue.
        status: existing?.status === "staff_confirmed" ? "staff_confirmed" : "pending",
        evidenceIds: existing?.evidenceIds || body.evidenceIds || [],
        previousVersionId: existing?.status === "approved" ? existing.id : existing?.previousVersionId,
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await saveAuditRecord(record);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: existing ? "save-audit-record" : "create-audit-record",
        recordId: record.id,
        submittedBy: record.submittedBy,
        entityType: record.entityType,
      });
      return jsonResponse({ record }, existing ? 200 : 201);
    }

    if (action === "records-import" && request.method === "POST") {
      if (!isEditor(session)) return jsonResponse({ error: "Only editors can import records." }, 403);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      const bytes = decodeBase64(body.base64, MAX_IMPORT_BYTES);
      const records = await importWorkbook(bytes, code, session.username);
      await appendAuditLog({ collegeCode: code, actor: session.username, action: "bulk-import-audit-records", count: records.length });
      return jsonResponse({ imported: records.length });
    }

    if (action === "evidence" && request.method === "GET") {
      if (!VIEW_ROLES.has(session.role)) return jsonResponse({ error: "Read access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const evidence = await listAuditEvidence(code, {
        recordId: url.searchParams.get("recordId") || "",
        status: url.searchParams.get("status") || "",
      });
      return jsonResponse({ evidence: evidence.map(publicEvidenceMetadata) });
    }

    if (action === "evidence-upload" && request.method === "POST") {
      if (!isEditor(session) && session.role !== "staff") {
        return jsonResponse({ error: "You cannot upload evidence." }, 403);
      }
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      if (session.role === "staff" && body.recordId) {
        return jsonResponse({ error: "Staff uploads must create a new event and cannot attach to existing records." }, 403);
      }
      const extension = ALLOWED_EVIDENCE_TYPES.get(body.mimeType);
      if (!extension) return jsonResponse({ error: "Only PDF, Word, Excel, CSV, JPEG, PNG, and WebP evidence is accepted." }, 415);
      const bytes = decodeBase64(body.base64, MAX_EVIDENCE_BYTES);
      const exif = await exifMetadata(body.mimeType, bytes);
      let record = body.recordId ? await getAuditRecord(code, body.recordId) : null;
      if (body.recordId && !record) return jsonResponse({ error: "Linked audit record not found." }, 404);
      if (!record && String(body.eventTitle || "").trim()) {
        record = validateAuditRecord({
          id: crypto.randomUUID(),
          collegeCode: code,
          academicYear: normalizeAcademicYear(body.academicYear),
          entityType: "events",
          data: {
            title: String(body.eventTitle).slice(0, 200),
            event_type: String(body.eventType || "event").slice(0, 100),
            date: exif.capturedAt?.slice(0, 10) || new Date().toISOString().slice(0, 10),
            organizer: session.username,
          },
          createdBy: session.username,
          status: "pending",
          evidenceIds: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        await saveAuditRecord(record);
      }
      if (!record) return jsonResponse({ error: "Choose an audit record or provide a new event title." }, 400);
      const id = crypto.randomUUID();
      const metadata = {
        id,
        collegeCode: code,
        college_code: code,
        recordId: record.id,
        record_id: record.id,
        academicYear: record.academicYear,
        academic_year: record.academicYear,
        evidenceType: String(body.evidenceType || "general-evidence").slice(0, 100),
        evidence_type: String(body.evidenceType || "general-evidence").slice(0, 100),
        originalFilename: cleanFilename(body.filename, extension),
        mimeType: body.mimeType,
        size: bytes.byteLength,
        createdBy: session.username,
        created_by: session.username,
        createdAt: new Date().toISOString(),
        status: "pending",
        containsStudentPersonalData: true,
        exif,
      };
      let saved;
      try {
        saved = await saveAuditEvidence(metadata, bytes, { record });
      } catch (error) {
        if (error instanceof EvidenceUploadError) return failedUploadResponse(error, { recordId: record.id });
        throw error;
      }
      record.evidenceIds = [...new Set([...(record.evidenceIds || []), id])];
      record.updatedAt = new Date().toISOString();
      await saveAuditRecord(record);
      await appendAuditLog({ collegeCode: code, actor: session.username, action: "upload-audit-evidence", evidenceId: id, recordId: record.id });
      return jsonResponse({ evidence: saved, recordId: record.id }, 201);
    }

    if (action === "evidence-review" && request.method === "POST") {
      if (!isEditor(session)) return jsonResponse({ error: "Only editors can review evidence." }, 403);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      const evidence = await getAuditEvidence(code, body.evidenceId);
      if (!evidence) return jsonResponse({ error: "Evidence not found." }, 404);
      if (!["approved", "rejected"].includes(body.status)) {
        return jsonResponse({ error: "Choose approved or rejected." }, 400);
      }
      evidence.status = body.status;
      evidence.containsStudentPersonalData = body.containsStudentPersonalData !== false;
      evidence.reviewedBy = session.username;
      evidence.reviewedAt = new Date().toISOString();
      await saveAuditEvidence(evidence, null);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: `review-audit-evidence-${body.status}`,
        evidenceId: evidence.id,
      });
      return jsonResponse({ evidence });
    }

    if (action === "evidence-download" && request.method === "GET") {
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const id = url.searchParams.get("evidenceId") || "";
      const evidence = await getAuditEvidence(code, id);
      if (!evidence) return jsonResponse({ error: "Evidence not found." }, 404);
      const bytes = await getAuditEvidenceFile(code, id);
      if (!bytes) return jsonResponse({ error: "Evidence file is missing." }, 404);
      const inline = url.searchParams.get("inline") === "1" && /^(image\/(jpeg|png|webp)|application\/pdf)$/.test(evidence.mimeType);
      return new Response(bytes, {
        headers: {
          "Content-Type": evidence.mimeType,
          "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${evidence.originalFilename.replace(/["\\]/g, "_")}"`,
          "X-Content-Type-Options": "nosniff",
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (action === "ai-upload" && request.method === "POST") {
      // One file per request so the page can show a tick or Retry per file.
      if (!isEditor(session)) return jsonResponse({ error: "Only editors can upload documents for AI." }, 403);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      const mimeType = String(body.mimeType || "");
      if (!AI_FILE_TYPES.has(mimeType)) return jsonResponse({ error: "Use PDF, Word (.docx), Excel (.xlsx), CSV or an image." }, 415);
      const bytes = decodeBase64(body.base64, MAX_EVIDENCE_BYTES);
      const name = cleanFilename(body.filename, ALLOWED_EVIDENCE_TYPES.get(mimeType) || "");
      let filled;
      try {
        filled = await fillRecordWithAi({ files: [{ name, mimeType, bytes }], hintType: String(body.hintType || "") });
      } catch (error) {
        return jsonResponse({ error: error.message, stage: "ai" }, 502);
      }
      const now = new Date().toISOString();
      const missingFields = filled.missing.map((item) => (item === "title" ? TITLE_FIELD : DATE_FIELD)[filled.entityType]).filter(Boolean);
      const record = validateAuditRecord({
        id: crypto.randomUUID(),
        collegeCode: code,
        academicYear: filled.academicYear,
        entityType: filled.entityType,
        data: filled.data,
        uncertainFields: [...new Set([...filled.uncertainFields, ...missingFields])],
        source: "ai_upload",
        sourceFile: name,
        submittedBy: { name: session.username, phone: "" },
        createdBy: session.username,
        status: "pending", // never auto-approved
        evidenceIds: [],
        createdAt: now,
        updatedAt: now,
      });
      const fileHash = crypto.createHash("sha256").update(bytes).digest("hex");
      const duplicates = findDuplicates(record, await listAuditRecords(code, { entityType: record.entityType }), {
        evidence: await listAuditEvidence(code),
        sha256: [fileHash],
      });
      if (duplicates.length) record.duplicateOf = duplicates;
      await saveAuditRecord(record);
      const evidence = {
        id: crypto.randomUUID(),
        collegeCode: code,
        college_code: code,
        recordId: record.id,
        record_id: record.id,
        academicYear: record.academicYear,
        academic_year: record.academicYear,
        evidenceType: "source-document",
        evidence_type: "source-document",
        originalFilename: name,
        mimeType,
        size: bytes.byteLength,
        sha256: fileHash,
        createdBy: session.username,
        created_by: session.username,
        createdAt: now,
        source: "ai_upload",
        status: "pending",
        containsStudentPersonalData: true,
        exif: await exifMetadata(mimeType, bytes),
      };
      await appendAuditLog({ collegeCode: code, actor: session.username, action: "ai-create-audit-record", recordId: record.id, submittedBy: record.submittedBy });
      try {
        const saved = await saveAuditEvidence(evidence, bytes, { record });
        record.evidenceIds = [saved.id];
        await saveAuditRecord(record);
        return jsonResponse({ record, evidence: saved, missing: filled.missing }, 201);
      } catch (error) {
        if (error instanceof EvidenceUploadError) return failedUploadResponse(error, { record });
        throw error;
      }
    }

    if (action === "evidence-retry" && request.method === "POST") {
      if (!isEditor(session)) return jsonResponse({ error: "Only editors can retry uploads." }, 403);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      const evidence = await getAuditEvidence(code, body.evidenceId);
      if (!evidence) return jsonResponse({ error: "Evidence not found." }, 404);
      const bytes = decodeBase64(body.base64, MAX_EVIDENCE_BYTES);
      const record = evidence.recordId ? await getAuditRecord(code, evidence.recordId) : null;
      try {
        const saved = await saveAuditEvidence({ ...evidence, mimeType: evidence.mimeType || body.mimeType }, bytes, { record });
        if (record && !(record.evidenceIds || []).includes(saved.id)) {
          record.evidenceIds = [...(record.evidenceIds || []), saved.id];
          record.updatedAt = new Date().toISOString();
          await saveAuditRecord(record);
        }
        await appendAuditLog({ collegeCode: code, actor: session.username, action: "retry-audit-evidence-upload", evidenceId: saved.id });
        return jsonResponse({ evidence: saved });
      } catch (error) {
        if (error instanceof EvidenceUploadError) return failedUploadResponse(error);
        throw error;
      }
    }

    if (action === "evidence-link" && request.method === "GET") {
      if (!VIEW_ROLES.has(session.role)) return jsonResponse({ error: "Read access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const id = url.searchParams.get("evidenceId") || "";
      const evidence = await getAuditEvidence(code, id);
      if (!evidence || evidence.uploadStatus === "failed") return jsonResponse({ error: "Evidence file not found." }, 404);
      const link = await getAuditEvidenceLink(code, id);
      return jsonResponse(link || {
        url: `/audit-api?${new URLSearchParams({ action: "evidence-download", collegeCode: code, evidenceId: id, inline: "1" })}`,
        expiresAt: null,
      }, 200, { "Cache-Control": "no-store" });
    }

    if (action === "review-queue" && request.method === "GET") {
      if (!VIEW_ROLES.has(session.role)) return jsonResponse({ error: "Read access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const [records, evidence, all] = await Promise.all([
        listAuditRecords(code, { status: "pending,staff_confirmed" }),
        listAuditEvidence(code),
        listAuditRecords(code),
      ]);
      const titles = new Map(all.map((record) => [record.id, `${record.entityType}: ${record.data?.[TITLE_FIELD[record.entityType]] || record.id} (${record.status})`]));
      return jsonResponse({
        records: records.map((record) => ({
          ...record,
          awaitingApproval: isAwaitingApproval(record),
          missing: missingEssentials(record.entityType, record.data),
          duplicates: (record.duplicateOf || []).map((id) => ({ id, label: titles.get(id) || id })),
          evidence: evidence.filter((item) => item.recordId === record.id),
        })),
        failedUploads: evidence.filter((item) => item.uploadStatus === "failed"),
      });
    }

    if (action === "storage-config" && request.method === "GET") {
      if (!isEditor(session)) return jsonResponse({ error: "Editor access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const [config, migration] = await Promise.all([getEvidenceStorageConfig(code), getMigrationState()]);
      return jsonResponse({
        ...config,
        usingNewStorage: await accreditationUsesWorker(),
        migration: session.role === "super_admin" ? migration : { status: migration.status },
      });
    }

    if (action === "storage-config" && request.method === "POST") {
      if (!STORAGE_ADMIN_ROLES.has(session.role)) return jsonResponse({ error: "Only a college admin can change file storage." }, 403);
      if (!accreditationRemoteConfigured()) return jsonResponse({ error: "The accreditation storage service is not set up yet." }, 400);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      const config = await setEvidenceStorageConfig(code, {
        storageType: body.storageType,
        sharedDriveId: body.sharedDriveId,
        rootFolder: "NAAC Evidence",
      });
      await appendAuditLog({ collegeCode: code, actor: session.username, action: "set-evidence-storage", storageType: config.storageType });
      return jsonResponse(config);
    }

    if (action === "storage-test" && request.method === "POST") {
      if (!STORAGE_ADMIN_ROLES.has(session.role)) return jsonResponse({ error: "Only a college admin can test file storage." }, 403);
      if (!accreditationRemoteConfigured()) return jsonResponse({ error: "The accreditation storage service is not set up yet." }, 400);
      const body = await readJson(request);
      const code = await requireCollege(request, session, body);
      return jsonResponse(await testEvidenceStorage(code));
    }

    if (action === "storage-info" && request.method === "GET") {
      if (!STORAGE_ADMIN_ROLES.has(session.role)) return jsonResponse({ error: "Admin access required." }, 403);
      if (!accreditationRemoteConfigured()) return jsonResponse({ serviceAccountEmail: null, configured: false });
      return jsonResponse({ ...(await remoteCall("storage/info")), configured: true });
    }

    if (action === "migration" && request.method === "POST") {
      if (session.role !== "super_admin") return jsonResponse({ error: "Super admin access required." }, 403);
      await appendAuditLog({ actor: session.username, action: "start-accreditation-migration" });
      return jsonResponse(await startMigration(url.origin, session.username), 202);
    }

    if (action === "staff-members" && request.method === "GET") {
      if (!STAFF_ADMIN_ROLES.has(session.role)) return jsonResponse({ error: "Institute admin access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      return jsonResponse({ members: await listStaffMembers(code) });
    }

    if (action === "staff-members" && request.method === "POST") {
      if (!STAFF_ADMIN_ROLES.has(session.role)) return jsonResponse({ error: "Institute admin access required." }, 403);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      if (body.action === "remove") {
        const removed = await removeStaffMember(code, String(body.id || ""));
        if (!removed) return jsonResponse({ error: "Staff member not found." }, 404);
        await appendAuditLog({ collegeCode: code, actor: session.username, action: "remove-staff-member", target: `${removed.name} ${removed.phone}` });
        return jsonResponse({ ok: true });
      }
      if (body.action === "deactivate" || body.action === "activate") {
        const member = await setStaffActive(code, String(body.id || ""), body.action === "activate", session.username);
        await appendAuditLog({ collegeCode: code, actor: session.username, action: `${body.action}-staff-member`, target: `${member.name} ${member.phone}` });
        return jsonResponse({ member });
      }
      const { member, created, previous } = await saveStaffMember(code, {
        id: body.id || undefined, name: body.name, phone: body.phone, role: body.role,
      }, session.username);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: created ? "add-staff-member" : "edit-staff-member",
        target: `${member.name} ${member.phone}`,
        role: member.role,
        ...(previous && previous.role !== member.role ? { previousRole: previous.role } : {}),
      });
      let welcomeSent = null;
      if (created || (previous && previous.phone !== member.phone)) {
        const institute = (await getInstitutes())[code] || code;
        const text = member.role === "naac_coordinator"
          ? `You have been added as NAAC coordinator for ${institute}. You can now send event photos and documents here, get the daily approval summary, and approve records by replying.`
          : `You have been added as staff for ${institute}. You can now send event photos and documents here.`;
        welcomeSent = await notifyWhatsApp(code, member.phone, text, process.env.WA_TEMPLATE_STAFF_WELCOME
          ? { name: process.env.WA_TEMPLATE_STAFF_WELCOME, params: [member.role === "naac_coordinator" ? "NAAC coordinator" : "staff", institute] }
          : null);
      }
      return jsonResponse({ member, welcomeSent }, created ? 201 : 200);
    }

    if (action === "readiness" && request.method === "GET") {
      if (!VIEW_ROLES.has(session.role)) return jsonResponse({ error: "Read access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const academicYear = normalizeAcademicYear(url.searchParams.get("academicYear") || "");
      const framework = await getFramework(url.searchParams.get("frameworkId") || "");
      if (!framework) return jsonResponse({ error: "Framework version not found." }, 404);
      const readiness = await calculateReadiness(code, academicYear, framework);
      return jsonResponse({ readiness });
    }

    if (action === "audit-export" && request.method === "POST") {
      if (!isEditor(session)) return jsonResponse({ error: "Only editors can generate accreditation reports." }, 403);
      const body = await readJson(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = await requireCollege(request, session, body);
      const academicYear = normalizeAcademicYear(body.academicYear);
      const framework = await getFramework(body.frameworkId);
      if (!framework) return jsonResponse({ error: "Framework version not found." }, 404);
      const result = await generateAccreditationExports({
        collegeCode: code,
        academicYear,
        framework,
        createdBy: session.username,
      });
      return jsonResponse(result, 201);
    }

    if (action === "audit-exports" && request.method === "GET") {
      if (!VIEW_ROLES.has(session.role)) return jsonResponse({ error: "Read access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      return jsonResponse({ exports: await listAuditExports(code) });
    }

    if (action === "audit-export-download" && request.method === "GET") {
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const id = url.searchParams.get("exportId") || "";
      const exports = await listAuditExports(code);
      const item = exports.find((entry) => entry.id === id);
      if (!item) return jsonResponse({ error: "Export not found." }, 404);
      const bytes = await getAuditExportFile(code, id);
      if (!bytes) return jsonResponse({ error: "Export file is missing." }, 404);
      return new Response(bytes, {
        headers: {
          "Content-Type": item.mimeType,
          "Content-Disposition": `attachment; filename="${item.filename.replace(/["\\]/g, "_")}"`,
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (action === "audit-log" && request.method === "GET") {
      if (!VIEW_ROLES.has(session.role)) return jsonResponse({ error: "Read access required." }, 403);
      const code = selectedCollege(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      return jsonResponse({ entries: await listAuditLog(code) });
    }

    return jsonResponse({ error: "Not found." }, 404);
  } catch (error) {
    console.error("Accreditation API error", error.message);
    return jsonResponse({ error: error.message || "The accreditation request could not be completed." }, 400);
  }
};

export const config = { path: "/audit-api" };
