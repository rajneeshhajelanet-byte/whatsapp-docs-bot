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
} from "./lib/accreditation-store.mjs";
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
]);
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
        if (existing.previousVersionId) {
          const previous = await getAuditRecord(code, existing.previousVersionId);
          if (previous?.status === "approved") {
            previous.supersededBy = existing.id;
            previous.updatedAt = new Date().toISOString();
            await saveAuditRecord(previous);
          }
        }
        existing.status = "approved";
        existing.approvedBy = session.username;
        existing.approvedAt = new Date().toISOString();
        existing.updatedAt = existing.approvedAt;
        await saveAuditRecord(existing);
        await appendAuditLog({ collegeCode: code, actor: session.username, action: "approve-audit-record", recordId: existing.id });
        return jsonResponse({ record: existing });
      }
      if (body.action === "delete") {
        if (!existing) return jsonResponse({ error: "Record not found." }, 404);
        if (existing.status === "approved") return jsonResponse({ error: "Approved records cannot be deleted; create a corrected pending version." }, 409);
        await deleteAuditRecord(code, existing.id);
        await appendAuditLog({ collegeCode: code, actor: session.username, action: "delete-pending-audit-record", recordId: existing.id });
        return jsonResponse({ ok: true });
      }
      const record = validateAuditRecord({
        ...body,
        id: existing?.status === "approved" || !existing ? crypto.randomUUID() : existing.id,
        collegeCode: code,
        createdBy: existing?.createdBy || session.username,
        status: "pending",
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
      if (!extension) return jsonResponse({ error: "Only PDF, JPEG, PNG, and WebP evidence is accepted." }, 415);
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
      await saveAuditEvidence(metadata, bytes);
      record.evidenceIds = [...new Set([...(record.evidenceIds || []), id])];
      record.updatedAt = new Date().toISOString();
      await saveAuditRecord(record);
      await appendAuditLog({ collegeCode: code, actor: session.username, action: "upload-audit-evidence", evidenceId: id, recordId: record.id });
      return jsonResponse({ evidence: metadata, recordId: record.id }, 201);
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
      return new Response(bytes, {
        headers: {
          "Content-Type": evidence.mimeType,
          "Content-Disposition": `attachment; filename="${evidence.originalFilename.replace(/["\\]/g, "_")}"`,
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "private, no-store",
        },
      });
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
