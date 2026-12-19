import crypto from "node:crypto";
import ExcelJS from "exceljs";
import {
  createAdminSession,
  getAdminSession,
  getInstituteRegistry,
  getKnowledgeSourceKey,
  listInstituteDocs,
  saveInstituteDoc,
  saveInstituteRegistry,
  deleteAdminSession,
  validInstituteCode,
  clearSenderInstitute,
  getSenderInstitute,
  normalizeWhatsAppNumber,
  setAdminSenderMapping,
} from "./lib/data.mjs";
import { removeSiteRag, siteRagConfigured, siteRagStatus, syncSiteRag } from "./lib/site-rag.mjs";
import {
  deleteImportedDocument,
  getImportedDocument,
  getImportedOriginal,
  getImportJob,
  listImportJobs,
  listImportedDocuments,
  saveImportJob,
  saveImportedDocument,
} from "./lib/website-import-store.mjs";
import {
  createWebsiteImportJob,
  detectPossiblyPersonalData,
  normalizeWebsiteUrl,
} from "./lib/website-crawler.mjs";
import { triggerSiteImport } from "./lib/site-import-jobs.mjs";
import { clearDriveRagIndex } from "./lib/rag-index.mjs";
import { triggerDriveIndexSync } from "./lib/rag-index-jobs.mjs";
import {
  getAuditUser,
  getAuditUserByPhone,
  listAuditUsers,
  saveAuditUser,
  saveStaffPhoneMapping,
} from "./lib/accreditation-store.mjs";
import { appendAuditLog } from "./lib/accreditation-store.mjs";
import {
  filterAdmissionLeads,
  getAdmissionInsights,
  LEAD_STATUSES,
  upsertAdmissionLeadDetails,
} from "./lib/admission-analytics.mjs";
import { listAdmissionLeads } from "./lib/admission-store.mjs";
import {
  listCertificateRequests,
  deleteScholarshipScheme,
  listScholarshipSchemes,
  deletePlacementNotice,
  listPlacementNotices,
  listStudents,
  normalizeStudentPhone,
  saveCertificateRequest,
  saveScholarshipScheme,
  savePlacementNotice,
  saveStudent,
  validateStudent,
} from "./lib/college-services-store.mjs";
import { sendWhatsAppTextMessage } from "./lib/whatsapp-send.mjs";

const SESSION_COOKIE = "admin_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 250_000;
const MAX_TOTAL_BYTES = 1_000_000;
const MAX_FILES_PER_UPLOAD = 10;

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function cookieValue(request, name) {
  const cookieHeader = request.headers.get("cookie") || "";
  const item = cookieHeader.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : null;
}

function passwordMatches(input, configured) {
  if (typeof input !== "string" || input.length > 1024 || !configured) return false;
  const inputHash = crypto.createHash("sha256").update(input).digest();
  const configuredHash = crypto.createHash("sha256").update(configured).digest();
  return crypto.timingSafeEqual(inputHash, configuredHash);
}

async function readJsonRequest(request) {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    return null;
  }
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function isSafeFilename(name) {
  return typeof name === "string" &&
    name.length <= 100 &&
    /^[A-Za-z0-9][A-Za-z0-9._ -]*\.(md|txt)$/i.test(name) &&
    !name.includes("..");
}

async function authenticate(request) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return null;
  const session = await getAdminSession(token);
  if (session?.role === "workspace_user") return null;
  return session
    ? { role: session.role || "super_admin", username: session.username || "admin", ...session, token }
    : null;
}

function canAccessCollege(session, collegeCode) {
  return session.role === "super_admin" || session.collegeCode === collegeCode;
}

function isWriter(session) {
  return ["super_admin", "college_admin", "iqac_coordinator"].includes(session.role);
}

function safeReviewDocument(document) {
  const { markdown, ...metadata } = document;
  return metadata;
}

function safeImportJob(job) {
  const {
    queue,
    visited,
    robots,
    contentCandidates,
    seenHashes,
    triggerTokenHash,
    ...summary
  } = job;
  return {
    ...summary,
    errors: (summary.errors || []).slice(-20),
  };
}

function userWithoutCredentials(user) {
  const { passwordHash, passwordSalt, failedAttempts, lockedUntil, ...safeUser } = user;
  return safeUser;
}

function hashUserPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function normalizeStaffPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  return /^[1-9]\d{9,14}$/.test(normalized) ? normalized : "";
}

function admissionCollegeCode(session, requested) {
  const code = session.role === "super_admin"
    ? String(requested || "").toUpperCase()
    : String(session.collegeCode || "").toUpperCase();
  if (session.role !== "super_admin" && requested && String(requested).toUpperCase() !== code) return "";
  return validInstituteCode(code) ? code : "";
}

function excelCell(value) {
  if (typeof value !== "string") return value ?? "";
  return /^[=+\-@]/u.test(value.trimStart()) ? `'${value}` : value;
}

function isAdmissionManager(session) {
  return ["super_admin", "college_admin"].includes(session.role);
}

function certificateCollegeCode(session, requested) {
  const code = session.role === "super_admin"
    ? String(requested || "").toUpperCase()
    : String(session.collegeCode || "").toUpperCase();
  if (session.role !== "super_admin" && requested && String(requested).toUpperCase() !== code) return "";
  return validInstituteCode(code) ? code : "";
}

function cellText(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (value && typeof value === "object") {
    if (value.text) return String(value.text);
    if (Array.isArray(value.richText)) return value.richText.map((item) => item.text || "").join("");
    if (value.result !== undefined) return cellText(value.result);
  }
  return String(value ?? "").trim();
}

function normalizeRosterHeader(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function rosterStudentFromRow(headers, row, collegeCode) {
  const values = Object.fromEntries(headers.map((header, index) => [header, cellText(row.getCell(index + 1).value)]));
  const pick = (...names) => names.map(normalizeRosterHeader).map((name) => values[name]).find(Boolean) || "";
  const rawDob = pick("dob", "date_of_birth", "date of birth");
  const dob = rawDob;
  const name = pick("name", "student_name", "studentname");
  if (!name) return { error: "Student name is required." };
  const dateParts = rawDob.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/u);
  if (dateParts) {
    return { error: "Use YYYY-MM-DD for dates of birth." };
  }
  const phones = [];
  for (const [header, relation] of [
    ["mobile", "student"], ["phone", "student"], ["studentmobile", "student"],
    ["fathermobile", "father"], ["fatherphone", "father"],
    ["mothermobile", "mother"], ["motherphone", "mother"],
  ]) {
    const number = values[header];
    if (number) phones.push({ number, relation });
  }
  return {
    student: {
      collegeCode,
      rollNo: pick("roll_no", "rollno", "roll_number", "rollnumber"),
      dob,
      name,
      branch: pick("branch", "program"),
      currentYear: pick("current_year", "currentyear", "year"),
      phones,
    },
  };
}

const CERTIFICATE_STATUSES = ["New", "In process", "Ready", "Collected", "Rejected"];
const CERTIFICATE_TRANSITIONS = {
  New: ["In process", "Rejected"],
  "In process": ["Ready", "Rejected"],
  Ready: ["Collected", "Rejected"],
  Collected: [],
  Rejected: [],
};

export default async (request) => {
  const url = new URL(request.url);
  const action = url.searchParams.get("action");
  if (request.method !== "GET" && request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
  }
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) {
    return jsonResponse({ error: "Request origin not allowed" }, 403);
  }

  try {
    if (action === "login" && request.method === "POST") {
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      const username = typeof body.username === "string" ? body.username.trim() : "";
      const superAdminUsername = process.env.SUPER_ADMIN_USER || "admin";
      const superAdminPassword = process.env.SUPER_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD;
      if (!superAdminPassword) {
        return jsonResponse({ error: "Configure SUPER_ADMIN_PASSWORD or the legacy ADMIN_PASSWORD." }, 503);
      }
      const isSuperAdmin = username === superAdminUsername &&
        passwordMatches(body.password, superAdminPassword);
      let identity;
      if (isSuperAdmin) {
        identity = { username: username || superAdminUsername, role: "super_admin" };
      } else {
        const user = await getAuditUser(username);
        if (user?.role === "workspace_user") {
          return jsonResponse({ error: "Use the institute workspace sign-in at /workspace." }, 403);
        }
        if (!user || user.enabled === false) return jsonResponse({ error: "Incorrect username or password." }, 401);
        if (user.lockedUntil > Date.now()) return jsonResponse({ error: "Account is temporarily locked." }, 423);
        const attemptedHash = hashUserPassword(String(body.password || ""), user.passwordSalt);
        const storedHash = Buffer.from(user.passwordHash || "", "hex");
        const providedHash = Buffer.from(attemptedHash, "hex");
        if (storedHash.length !== providedHash.length || !crypto.timingSafeEqual(storedHash, providedHash)) {
          user.failedAttempts = (user.failedAttempts || 0) + 1;
          if (user.failedAttempts >= 5) {
            user.failedAttempts = 0;
            user.lockedUntil = Date.now() + 15 * 60 * 1000;
          }
          await saveAuditUser(user);
          return jsonResponse({ error: "Incorrect username or password." }, 401);
        }
        user.failedAttempts = 0;
        user.lockedUntil = 0;
        await saveAuditUser(user);
        identity = {
          username: user.username,
          role: user.role,
          collegeCode: user.collegeCode,
        };
      }
      const token = crypto.randomBytes(32).toString("base64url");
      await createAdminSession(token, Date.now() + SESSION_TTL_MS, identity);
      const secure = process.env.CONTEXT === "dev" || process.env.NETLIFY_DEV === "true"
        ? ""
        : "; Secure";
      return jsonResponse(
        { ok: true },
        200,
        {
          "Set-Cookie": `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
        },
      );
    }

    if (action === "logout" && request.method === "POST") {
      const session = await authenticate(request);
      if (session) await deleteAdminSession(session.token);
      return jsonResponse(
        { ok: true },
        200,
        { "Set-Cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` },
      );
    }

    const session = await authenticate(request);
    if (!session) {
      return jsonResponse({ error: "Sign in to continue" }, 401);
    }

    if (action === "session" && request.method === "GET") {
      return jsonResponse({
        username: session.username,
        role: session.role,
        collegeCode: session.collegeCode || null,
      });
    }

    if (action === "certificate-settings" && request.method === "POST") {
      if (!isAdmissionManager(session)) return jsonResponse({ error: "Certificate settings access required." }, 403);
      const body = await readJsonRequest(request);
      if (!body || typeof body.enabled !== "boolean") {
        return jsonResponse({ error: "Set enabled to true or false." }, 400);
      }
      const code = certificateCollegeCode(session, body.collegeCode);
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const registry = await getInstituteRegistry();
      const college = registry.colleges.find((item) => item.code === code);
      if (!college) return jsonResponse({ error: "College not found." }, 404);
      college.certificateRequestsEnabled = body.enabled;
      await saveInstituteRegistry(registry);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: "set-certificate-requests",
        status: body.enabled ? "enabled" : "disabled",
      });
      return jsonResponse({ enabled: college.certificateRequestsEnabled });
    }

    if (action === "scholarship-settings" && request.method === "POST") {
      if (!isAdmissionManager(session)) return jsonResponse({ error: "Scholarship settings access required." }, 403);
      const body = await readJsonRequest(request);
      if (!body || typeof body.enabled !== "boolean") {
        return jsonResponse({ error: "Set enabled to true or false." }, 400);
      }
      const code = certificateCollegeCode(session, body.collegeCode);
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const registry = await getInstituteRegistry();
      const college = registry.colleges.find((item) => item.code === code);
      if (!college) return jsonResponse({ error: "College not found." }, 404);
      college.scholarshipsEnabled = body.enabled;
      await saveInstituteRegistry(registry);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: "set-scholarships",
        status: body.enabled ? "enabled" : "disabled",
      });
      return jsonResponse({ enabled: college.scholarshipsEnabled });
    }

    if (action === "scholarship-schemes" && request.method === "GET") {
      if (!["super_admin", "college_admin", "viewer"].includes(session.role)) {
        return jsonResponse({ error: "Scholarship access required." }, 403);
      }
      const code = certificateCollegeCode(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      return jsonResponse({
        schemes: await listScholarshipSchemes(code),
        enabled: Boolean((await getInstituteRegistry()).colleges.find((item) => item.code === code)?.scholarshipsEnabled),
      });
    }

    if (action === "scholarship-schemes" && request.method === "POST") {
      if (!isAdmissionManager(session)) {
        return jsonResponse({ error: "Only college admins can manage scholarship schemes." }, 403);
      }
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = certificateCollegeCode(session, body.collegeCode);
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const registry = await getInstituteRegistry();
      if (!registry.colleges.some((item) => item.code === code)) {
        return jsonResponse({ error: "College not found." }, 404);
      }
      if (body.action === "delete") {
        if (typeof body.id !== "string" || !body.id) return jsonResponse({ error: "Choose a scholarship to delete." }, 400);
        const existed = (await listScholarshipSchemes(code)).some((scheme) => scheme.id === body.id);
        if (!existed) return jsonResponse({ error: "Scholarship scheme not found." }, 404);
        await deleteScholarshipScheme(code, body.id);
        await appendAuditLog({
          collegeCode: code,
          actor: session.username,
          action: "delete-scholarship-scheme",
          target: body.id,
        });
        return jsonResponse({ deleted: true });
      }
      if (body.requiredDocuments !== undefined && !Array.isArray(body.requiredDocuments)) {
        return jsonResponse({ error: "Required documents must be a list of text items." }, 400);
      }
      const existing = body.id
        ? (await listScholarshipSchemes(code)).find((scheme) => scheme.id === body.id)
        : null;
      if (body.id && !existing) return jsonResponse({ error: "Scholarship scheme not found." }, 404);
      let scheme;
      try {
        scheme = await saveScholarshipScheme({
          ...existing,
          ...body,
          collegeCode: code,
          id: existing?.id,
          createdAt: existing?.createdAt,
        });
      } catch (error) {
        return jsonResponse({ error: error.message }, 400);
      }
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: existing ? "update-scholarship-scheme" : "create-scholarship-scheme",
        target: scheme.id,
      });
      return jsonResponse({ scheme }, existing ? 200 : 201);
    }

    if (action === "placement-settings" && request.method === "POST") {
      if (!isAdmissionManager(session)) return jsonResponse({ error: "Placement settings access required." }, 403);
      const body = await readJsonRequest(request);
      if (!body || typeof body.enabled !== "boolean") {
        return jsonResponse({ error: "Set enabled to true or false." }, 400);
      }
      const code = certificateCollegeCode(session, body.collegeCode);
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const registry = await getInstituteRegistry();
      const college = registry.colleges.find((item) => item.code === code);
      if (!college) return jsonResponse({ error: "College not found." }, 404);
      college.placementsEnabled = body.enabled;
      await saveInstituteRegistry(registry);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: "set-placements",
        status: body.enabled ? "enabled" : "disabled",
      });
      return jsonResponse({ enabled: college.placementsEnabled });
    }

    if (action === "placement-notices" && request.method === "GET") {
      if (!["super_admin", "college_admin", "viewer"].includes(session.role)) {
        return jsonResponse({ error: "Placement information access required." }, 403);
      }
      const code = certificateCollegeCode(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const registry = await getInstituteRegistry();
      const college = registry.colleges.find((item) => item.code === code);
      if (!college) return jsonResponse({ error: "College not found." }, 404);
      return jsonResponse({
        notices: await listPlacementNotices(code),
        enabled: college.placementsEnabled === true,
      });
    }

    if (action === "placement-notices" && request.method === "POST") {
      if (!isAdmissionManager(session)) {
        return jsonResponse({ error: "Only college admins can manage placement notices." }, 403);
      }
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = certificateCollegeCode(session, body.collegeCode);
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const registry = await getInstituteRegistry();
      if (!registry.colleges.some((item) => item.code === code)) {
        return jsonResponse({ error: "College not found." }, 404);
      }
      if (body.action === "delete") {
        if (typeof body.id !== "string" || !body.id) return jsonResponse({ error: "Choose a placement notice to delete." }, 400);
        const existed = (await listPlacementNotices(code)).some((notice) => notice.id === body.id);
        if (!existed) return jsonResponse({ error: "Placement notice not found." }, 404);
        await deletePlacementNotice(code, body.id);
        await appendAuditLog({
          collegeCode: code,
          actor: session.username,
          action: "delete-placement-notice",
          target: body.id,
        });
        return jsonResponse({ deleted: true });
      }
      const existing = body.id
        ? (await listPlacementNotices(code)).find((notice) => notice.id === body.id)
        : null;
      if (body.id && !existing) return jsonResponse({ error: "Placement notice not found." }, 404);
      let notice;
      try {
        notice = await savePlacementNotice({
          ...existing,
          ...body,
          collegeCode: code,
          id: existing?.id,
          createdAt: existing?.createdAt,
        });
      } catch (error) {
        return jsonResponse({ error: error.message }, 400);
      }
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: existing ? "update-placement-notice" : "create-placement-notice",
        target: notice.id,
      });
      return jsonResponse({ notice }, existing ? 200 : 201);
    }

    if (action === "certificate-roster" && request.method === "GET") {
      if (!["super_admin", "college_admin", "viewer"].includes(session.role)) {
        return jsonResponse({ error: "Student roster access required." }, 403);
      }
      const code = certificateCollegeCode(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const students = await listStudents(code);
      return jsonResponse({ studentCount: students.length });
    }

    if (action === "certificate-roster" && request.method === "POST") {
      if (!isAdmissionManager(session)) return jsonResponse({ error: "Only college admins can import student rosters." }, 403);
      const declaredLength = Number(request.headers.get("content-length") || 0);
      if (declaredLength > 4_000_000) return jsonResponse({ error: "Roster workbook must be at most 4 MB." }, 413);
      const form = await request.formData();
      const code = certificateCollegeCode(session, form.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const registry = await getInstituteRegistry();
      if (!registry.colleges.some((item) => item.code === code)) {
        return jsonResponse({ error: "College not found." }, 404);
      }
      const file = form.get("file");
      if (!file || typeof file.arrayBuffer !== "function" || !/\.xlsx$/iu.test(file.name || "")) {
        return jsonResponse({ error: "Upload one .xlsx workbook." }, 400);
      }
      if (file.size > 4_000_000) return jsonResponse({ error: "Roster workbook must be at most 4 MB." }, 413);

      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(Buffer.from(await file.arrayBuffer()));
      const sheet = workbook.worksheets[0];
      if (!sheet || sheet.rowCount < 2 || sheet.rowCount > 5001) {
        return jsonResponse({ error: "Workbook must have a header and 1–5000 student rows." }, 400);
      }
      const headerRow = sheet.getRow(1);
      const headers = [];
      headerRow.eachCell({ includeEmpty: true }, (cell, column) => {
        headers[column - 1] = normalizeRosterHeader(cellText(cell.value));
      });
      const hasPhoneColumn = ["mobile", "phone", "studentmobile", "fathermobile", "fatherphone", "mothermobile", "motherphone"]
        .some((header) => headers.includes(header));
      if (!headers.includes("rollno") && !headers.includes("rollnumber") ||
        !headers.includes("dob") && !headers.includes("dateofbirth") ||
        !hasPhoneColumn || !headers.some((header) => ["name", "studentname"].includes(header))) {
        return jsonResponse({
          error: "Include roll_no, dob (YYYY-MM-DD), name, and at least one mobile column. Optional: father_mobile and mother_mobile.",
        }, 400);
      }
      const records = [];
      const invalidRows = [];
      for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
        const row = sheet.getRow(rowNumber);
        if (!row.hasValues) continue;
        const parsed = rosterStudentFromRow(headers, row, code);
        if (parsed.error) {
          invalidRows.push(rowNumber);
          continue;
        }
        try {
          const student = validateStudent(parsed.student);
          if (!student.phones.every((item) => normalizeStudentPhone(item.number))) throw new Error("invalid phone");
          records.push(student);
        } catch {
          invalidRows.push(rowNumber);
        }
      }
      if (invalidRows.length) {
        return jsonResponse({
          error: "Roster import stopped because some rows are invalid. No records were imported.",
          invalidRows: invalidRows.slice(0, 50),
        }, 400);
      }
      for (const student of records) await saveStudent(student);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: "import-certificate-student-roster",
        status: `${records.length} records`,
      });
      return jsonResponse({ imported: records.length });
    }

    if (action === "certificate-requests" && request.method === "GET") {
      if (!["super_admin", "college_admin", "viewer"].includes(session.role)) {
        return jsonResponse({ error: "Certificate request access required." }, 403);
      }
      const code = certificateCollegeCode(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const requests = (await listCertificateRequests(code)).map((item) => ({
        ticket: item.ticket,
        collegeCode: item.collegeCode,
        rollNo: item.rollNo,
        name: item.name,
        requestType: item.requestType,
        purpose: item.purpose,
        status: item.status,
        remarks: item.remarks,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      }));
      return jsonResponse({ requests, statuses: CERTIFICATE_STATUSES });
    }

    if (action === "certificate-requests" && request.method === "POST") {
      if (!isAdmissionManager(session)) {
        return jsonResponse({ error: "Only college admins can update certificate requests." }, 403);
      }
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = certificateCollegeCode(session, body.collegeCode);
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      if (!CERTIFICATE_STATUSES.includes(body.status) || typeof body.ticket !== "string") {
        return jsonResponse({ error: "Choose a valid ticket and status." }, 400);
      }
      if (body.remarks !== undefined && (typeof body.remarks !== "string" || body.remarks.length > 1000)) {
        return jsonResponse({ error: "Remarks must be text of at most 1000 characters." }, 400);
      }
      const requestRecord = (await listCertificateRequests(code))
        .find((item) => item.ticket === body.ticket);
      if (!requestRecord) return jsonResponse({ error: "Certificate request not found." }, 404);
      if (body.status !== requestRecord.status &&
        !CERTIFICATE_TRANSITIONS[requestRecord.status]?.includes(body.status)) {
        return jsonResponse({ error: `Cannot move a request from ${requestRecord.status} to ${body.status}.` }, 409);
      }
      const previousStatus = requestRecord.status;
      requestRecord.status = body.status;
      requestRecord.remarks = String(body.remarks || "").trim();
      requestRecord.updatedAt = new Date().toISOString();
      await saveCertificateRequest(requestRecord);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: "update-certificate-request",
        target: requestRecord.ticket,
        status: requestRecord.status,
      });

      let notificationSent = null;
      if (previousStatus !== requestRecord.status) {
        const messages = {
          en: `Update for certificate request ${requestRecord.ticket}: ${requestRecord.status}.`,
          hi: `सर्टिफिकेट अनुरोध ${requestRecord.ticket} की स्थिति: ${requestRecord.status}।`,
          hinglish: `Certificate request ${requestRecord.ticket} ka status: ${requestRecord.status}.`,
        };
        try {
          notificationSent = await sendWhatsAppTextMessage(
            requestRecord.phone,
            messages[requestRecord.language] || messages.en,
          );
        } catch (error) {
          console.error("Certificate status notification failed", requestRecord.ticket, error.message);
          notificationSent = false;
        }
        if (!notificationSent) {
          console.error("Certificate status notification not delivered", requestRecord.ticket);
        }
      }
      return jsonResponse({
        request: {
          ticket: requestRecord.ticket,
          status: requestRecord.status,
          remarks: requestRecord.remarks,
          updatedAt: requestRecord.updatedAt,
        },
        notificationSent,
      });
    }

    if (action === "admission-leads" && request.method === "GET") {
      if (!isAdmissionManager(session)) return jsonResponse({ error: "Admission lead access required." }, 403);
      const code = admissionCollegeCode(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const leads = await listAdmissionLeads(code);
      const filters = {
        branch: url.searchParams.get("branch") || "",
        status: url.searchParams.get("status") || "",
        from: url.searchParams.get("from") || "",
        to: url.searchParams.get("to") || "",
        minScore: url.searchParams.get("minScore") || "",
        maxScore: url.searchParams.get("maxScore") || "",
        search: url.searchParams.get("search") || "",
      };
      const now = new Date();
      const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const weekStart = today - ((now.getUTCDay() + 6) % 7) * 86400000;
      const branchCounts = Object.fromEntries(leads.reduce((counts, lead) => {
        const branch = lead.branch || "Not specified";
        counts.set(branch, (counts.get(branch) || 0) + 1);
        return counts;
      }, new Map()));
      const staff = (await listAuditUsers())
        .filter((user) => user.role === "staff" && user.collegeCode === code && user.enabled !== false)
        .map(({ username }) => ({ username }));
      return jsonResponse({
        leads: filterAdmissionLeads(leads, filters),
        statuses: LEAD_STATUSES,
        staff,
        stats: {
          today: leads.filter((lead) => new Date(lead.createdAt).getTime() >= today).length,
          week: leads.filter((lead) => new Date(lead.createdAt).getTime() >= weekStart).length,
          total: leads.length,
          byBranch: branchCounts,
        },
      });
    }

    if (action === "admission-leads" && request.method === "POST") {
      if (!isAdmissionManager(session)) return jsonResponse({ error: "Admission lead access required." }, 403);
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = admissionCollegeCode(session, body.collegeCode);
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const patch = {};
      if (body.status !== undefined) {
        if (!LEAD_STATUSES.includes(body.status)) {
          return jsonResponse({ error: "Choose a supported admission lead status." }, 400);
        }
        patch.status = body.status;
      }
      if (body.notes !== undefined) {
        if (typeof body.notes !== "string") return jsonResponse({ error: "Lead notes must be text." }, 400);
        patch.notes = body.notes;
      }
      if (body.assignedTo !== undefined) {
        if (typeof body.assignedTo !== "string") return jsonResponse({ error: "Assignee must be a staff username." }, 400);
        const assignedTo = String(body.assignedTo || "");
        if (assignedTo) {
          const staff = await listAuditUsers();
          if (!staff.some((user) =>
            user.username === assignedTo && user.role === "staff" &&
            user.collegeCode === code && user.enabled !== false)) {
            return jsonResponse({ error: "Assign leads only to active staff for this college." }, 400);
          }
        }
        patch.assignedTo = assignedTo;
      }
      const lead = await upsertAdmissionLeadDetails(code, String(body.leadId || ""), patch);
      if (!lead) return jsonResponse({ error: "Admission lead not found." }, 404);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: "update-admission-lead",
        target: lead.id,
        status: lead.status,
      });
      return jsonResponse({ lead });
    }

    if (action === "admission-leads-export" && request.method === "GET") {
      if (!isAdmissionManager(session)) return jsonResponse({ error: "Admission lead access required." }, 403);
      const code = admissionCollegeCode(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const filters = Object.fromEntries([
        "branch", "status", "from", "to", "minScore", "maxScore", "search",
      ].map((key) => [key, url.searchParams.get(key) || ""]));
      const leads = filterAdmissionLeads(await listAdmissionLeads(code), filters);
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet("Admission Leads");
      sheet.addRow([
        "Name", "Phone", "Branch", "Current status", "Entrance exam", "Score", "City",
        "Source", "Enquiry", "Lead status", "Assigned to", "Notes", "Created at",
      ]);
      for (const lead of leads) {
        sheet.addRow([
          lead.name, lead.phone, lead.branch, lead.currentStatus, lead.entranceExam,
          lead.score, lead.city, lead.source, lead.firstQuestion, lead.status,
          lead.assignedTo, lead.notes, lead.createdAt,
        ].map(excelCell));
      }
      sheet.columns.forEach((column) => { column.width = Math.min(42, Math.max(12, column.header?.length || 16)); });
      const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
      return new Response(bytes, {
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${code}-admission-leads.xlsx"`,
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (action === "admission-insights" && request.method === "GET") {
      if (!["super_admin", "college_admin", "iqac_coordinator", "viewer"].includes(session.role)) {
        return jsonResponse({ error: "Insights access required." }, 403);
      }
      const code = admissionCollegeCode(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      return jsonResponse({ insights: await getAdmissionInsights(code) });
    }

    if (action === "admission-insights-export" && request.method === "GET") {
      if (!["super_admin", "college_admin", "iqac_coordinator", "viewer"].includes(session.role)) {
        return jsonResponse({ error: "Insights access required." }, 403);
      }
      const code = admissionCollegeCode(session, url.searchParams.get("collegeCode"));
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const insights = await getAdmissionInsights(code);
      const workbook = new ExcelJS.Workbook();
      const overview = workbook.addWorksheet("Overview");
      overview.addRows([
        ["Metric", "Value"],
        ["Messages today", insights.totals.today],
        ["Messages this week", insights.totals.week],
        ["Messages this month", insights.totals.month],
        ["Unique users this month", insights.totals.uniqueUsers],
        ["Peak hour", insights.peakHour === null ? "No data" : `${insights.peakHour}:00`],
        ["Admission enquiries", insights.leadFunnel.enquiries],
        ["Leads", insights.leadFunnel.leads],
        ["Contacted", insights.leadFunnel.contacted],
        ["Admitted", insights.leadFunnel.admitted],
      ]);
      const topics = workbook.addWorksheet("Topics");
      topics.addRow(["Topic", "This week", "This month"]);
      for (const topic of new Set([
        ...Object.keys(insights.topics.week),
        ...Object.keys(insights.topics.month),
      ])) {
        topics.addRow([topic, insights.topics.week[topic] || 0, insights.topics.month[topic] || 0]);
      }
      const questions = workbook.addWorksheet("Unanswered");
      questions.addRow(["Question (anonymized)", "Count", "Topic"]);
      for (const item of insights.unanswered) {
        questions.addRow([excelCell(item.question), item.count, excelCell(item.topic)]);
      }
      const daily = workbook.addWorksheet("Daily messages");
      daily.addRow(["Date", "Messages"]);
      for (const item of insights.daily) daily.addRow([item.date, item.count]);
      const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
      return new Response(bytes, {
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${code}-admission-insights.xlsx"`,
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (action === "insight-answer" && request.method === "POST") {
      if (!isWriter(session)) return jsonResponse({ error: "Only college editors can create FAQ drafts." }, 403);
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const code = admissionCollegeCode(session, body.collegeCode);
      if (!code) return jsonResponse({ error: "A valid college scope is required." }, 400);
      const question = String(body.question || "").trim().slice(0, 240);
      const answer = String(body.answer || "").trim();
      if (question.length < 4 || answer.length < 10 || answer.length > 20_000) {
        return jsonResponse({ error: "Add a question and an answer between 10 and 20,000 characters." }, 400);
      }
      const markdown = `## ${question}\n\n${answer}`;
      if (detectPossiblyPersonalData(markdown)) {
        return jsonResponse({ error: "Possible personal data detected. Remove it before creating the FAQ draft." }, 400);
      }
      const registry = await getInstituteRegistry();
      const college = registry.colleges.find((item) => item.code === code);
      if (!college) return jsonResponse({ error: "College not found." }, 404);
      const id = crypto.randomUUID();
      const document = {
        id,
        collegeCode: code,
        knowledgeSource: college.knowledgeSource,
        title: `FAQ: ${question.slice(0, 100)}`,
        filename: `faq-${id}.md`,
        markdown,
        sourceUrl: `faq-analytics://${code}/${id}`,
        lastFetchedAt: new Date().toISOString(),
        contentHash: crypto.createHash("sha256").update(markdown).digest("hex"),
        category: "other",
        status: "pending_review",
        needsManualReview: false,
        personalDataSkipped: false,
        uploadedAt: Date.now(),
        uploadedBy: session.username,
      };
      await saveImportedDocument(document, null);
      await appendAuditLog({
        collegeCode: code,
        actor: session.username,
        action: "create-faq-knowledge-draft",
        target: id,
      });
      return jsonResponse({ document: safeReviewDocument(document) }, 201);
    }

    if (action === "audit-users" && request.method === "GET") {
      if (session.role !== "super_admin") return jsonResponse({ error: "Super admin access required." }, 403);
      return jsonResponse({ users: (await listAuditUsers()).map(userWithoutCredentials) });
    }

    if (action === "audit-users" && request.method === "POST") {
      if (session.role !== "super_admin") return jsonResponse({ error: "Super admin access required." }, 403);
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      const role = body.role;
      const allowedRoles = ["college_admin", "iqac_coordinator", "staff", "viewer", "workspace_user"];
      if (!/^[a-z0-9][a-z0-9._-]{2,49}$/.test(username) || !allowedRoles.includes(role)) {
        return jsonResponse({ error: "Choose a safe username and supported role." }, 400);
      }
      const collegeCode = typeof body.collegeCode === "string" ? body.collegeCode.toUpperCase() : "";
      const registry = await getInstituteRegistry();
      if (!registry.colleges.some((college) => college.code === collegeCode)) {
        return jsonResponse({ error: "Choose a registered college." }, 400);
      }
      const password = typeof body.password === "string" ? body.password : "";
      if (password.length < 12 || password.length > 1024) {
        return jsonResponse({ error: "Password must be 12–1024 characters." }, 400);
      }
      const existing = await getAuditUser(username);
      const phone = role === "staff" ? normalizeStaffPhone(body.phone) : "";
      if (role === "staff" && !phone) {
        return jsonResponse({ error: "Staff WhatsApp number must contain 10–15 digits." }, 400);
      }      if (phone) {
        const mapped = await getAuditUserByPhone(phone);
        if (mapped && mapped.username !== username) {
          return jsonResponse({ error: "That WhatsApp number is already assigned to another staff account." }, 409);
        }
      }
      const salt = crypto.randomBytes(16).toString("hex");
      const user = {
        username,
        role,
        collegeCode,
        phone,
        enabled: body.enabled !== false,
        passwordSalt: salt,
        passwordHash: hashUserPassword(password, salt),
        failedAttempts: 0,
        lockedUntil: 0,
        createdBy: existing?.createdBy || session.username,
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await saveAuditUser(user);
      if (phone) await saveStaffPhoneMapping(phone, username);
      await appendAuditLog({
        collegeCode,
        actor: session.username,
        action: existing ? "update-accreditation-user" : "create-accreditation-user",
        target: username,
        role,
      });
      return jsonResponse({ user: userWithoutCredentials(user) }, existing ? 200 : 201);
    }

    if (action === "audit-user-disable" && request.method === "POST") {
      if (session.role !== "super_admin") return jsonResponse({ error: "Super admin access required." }, 403);
      const body = await readJsonRequest(request);
      const username = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
      const user = await getAuditUser(username);
      if (!user) return jsonResponse({ error: "Account not found." }, 404);
      user.enabled = false;
      user.updatedAt = new Date().toISOString();
      await saveAuditUser(user);
      await appendAuditLog({
        collegeCode: user.collegeCode,
        actor: session.username,
        action: "disable-accreditation-user",
        target: user.username,
        role: user.role,
      });
      return jsonResponse({ user: userWithoutCredentials(user) });
    }

    if (action === "website-import-request" && request.method === "POST") {
      if (session.role !== "college_admin" || !session.collegeCode) {
        return jsonResponse({ error: "Only a college admin can request an import for their college." }, 403);
      }
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      if (body.permissionConfirmed !== true) {
        return jsonResponse({ error: "Confirm that the college has authorized this website import." }, 400);
      }
      const registry = await getInstituteRegistry();
      const college = registry.colleges.find((item) => item.code === session.collegeCode);
      if (!college) return jsonResponse({ error: "College not found" }, 404);
      const job = await createWebsiteImportJob({
        collegeCode: college.code,
        sourceUrl: body.websiteUrl,
        maxPages: body.maxPages,
        includeFiles: body.includeFiles !== false,
        requestedBy: session.username,
      });
      job.status = "requested";
      job.permissionConfirmed = body.permissionConfirmed === true;
      job.updatedAt = Date.now();
      await saveImportJob(job);
      return jsonResponse({ jobId: job.id, status: job.status }, 202);
    }

    if (action === "website-import-start" && request.method === "POST") {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can start a website import." }, 403);
      }
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      if (body.permissionConfirmed !== true) {
        return jsonResponse({ error: "Confirm that the college has authorized this website import." }, 400);
      }
      const collegeCode = typeof body.collegeCode === "string" ? body.collegeCode.toUpperCase() : "";
      const maxPages = body.maxPages === "" || body.maxPages == null
        ? 200
        : Number(body.maxPages);
      const job = await createWebsiteImportJob({
        collegeCode,
        sourceUrl: body.websiteUrl,
        maxPages,
        includeFiles: body.includeFiles !== false,
        requestedBy: session.username,
        resync: body.resync === true,
      });
      const registry = await getInstituteRegistry();
      registry.websiteSources[collegeCode] = {
        url: job.sourceUrl,
        maxPages: job.maxPages,
        includeFiles: job.includeFiles,
        weekly: body.weekly === true,
        permissionConfirmed: true,
      };
      await saveInstituteRegistry(registry);
      await triggerSiteImport(url.origin, job);
      return jsonResponse({ jobId: job.id, status: "queued" }, 202);
    }

    if (action === "live-website-sources" && request.method === "POST") {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can configure live website reading." }, 403);
      }
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      const collegeCode = typeof body.collegeCode === "string" ? body.collegeCode.trim().toUpperCase() : "";
      if (!validInstituteCode(collegeCode)) return jsonResponse({ error: "Invalid institute code." }, 400);
      if (!Array.isArray(body.urls) || body.urls.length > 3 ||
        body.urls.some((item) => typeof item !== "string" || item.trim().length > 500)) {
        return jsonResponse({ error: "Enter up to 3 website URLs, one per line." }, 400);
      }
      const urls = [];
      try {
        for (const rawUrl of body.urls.map((item) => item.trim()).filter(Boolean)) {
          const normalizedUrl = normalizeWebsiteUrl(rawUrl).href;
          if (!urls.includes(normalizedUrl)) urls.push(normalizedUrl);
        }
      } catch (error) {
        return jsonResponse({ error: error.message }, 400);
      }
      if (urls.length && body.permissionConfirmed !== true) {
        return jsonResponse({ error: "Confirm the organization has authorized live reading of these public websites." }, 400);
      }

      const registry = await getInstituteRegistry();
      if (!registry.colleges.some((college) => college.code === collegeCode)) {
        return jsonResponse({ error: "Institute not found." }, 404);
      }
      if (urls.length) {
        registry.liveWebsiteSources[collegeCode] = { urls, permissionConfirmed: true };
      } else {
        delete registry.liveWebsiteSources[collegeCode];
      }
      await saveInstituteRegistry(registry);
      // Index the site into D1 + Vectorize (or remove this college's index when the URLs are cleared).
      let index = { configured: siteRagConfigured() };
      if (index.configured) {
        try {
          index = { configured: true, ...(urls.length ? await syncSiteRag(collegeCode, urls) : await removeSiteRag(collegeCode)) };
        } catch (error) {
          index = { configured: true, error: error.message };
        }
      }
      return jsonResponse({ collegeCode, urls, index });
    }

    if (action === "site-index-sync" && request.method === "POST") {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can sync website indexes." }, 403);
      }
      const body = await readJsonRequest(request);
      const collegeCode = typeof body?.collegeCode === "string" ? body.collegeCode.trim().toUpperCase() : "";
      if (!validInstituteCode(collegeCode)) return jsonResponse({ error: "Invalid institute code." }, 400);
      if (!siteRagConfigured()) {
        return jsonResponse({ error: "Set SITE_RAG_URL and SITE_RAG_TOKEN in Netlify to enable website indexing." }, 400);
      }
      const registry = await getInstituteRegistry();
      const urls = registry.liveWebsiteSources?.[collegeCode]?.urls || [];
      if (!urls.length) return jsonResponse({ error: "Save the college's website URLs first." }, 400);
      const result = await syncSiteRag(collegeCode, urls);
      return jsonResponse(result, result.started ? 202 : 200); // started:false + reason when a run is already going
    }

    if (action === "site-index-status" && request.method === "GET") {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can view website indexes." }, 403);
      }
      const collegeCode = String(url.searchParams.get("collegeCode") || "").trim().toUpperCase();
      if (!validInstituteCode(collegeCode)) return jsonResponse({ error: "Invalid institute code." }, 400);
      if (!siteRagConfigured()) return jsonResponse({ configured: false });
      return jsonResponse({ configured: true, ...(await siteRagStatus(collegeCode)) });
    }

    if (action === "sender-mapping" && (request.method === "GET" || request.method === "POST")) {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can change phone-to-college mappings." }, 403);
      }
      const body = request.method === "POST" ? await readJsonRequest(request) : null;
      if (request.method === "POST" && !body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const phone = normalizeWhatsAppNumber(request.method === "GET" ? url.searchParams.get("phone") : body?.phone);
      if (!phone) return jsonResponse({ error: "Enter the WhatsApp number with country code, e.g. 919876543210." }, 400);
      const masked = `***${phone.slice(-4)}`;
      if (request.method === "POST") {
        if (body.clear === true) {
          await clearSenderInstitute(phone);
        } else {
          const collegeCode = typeof body.collegeCode === "string" ? body.collegeCode.trim().toUpperCase() : "";
          const registry = await getInstituteRegistry();
          if (!validInstituteCode(collegeCode) || !registry.colleges.some((college) => college.code === collegeCode)) {
            return jsonResponse({ error: "Institute not found." }, 404);
          }
          await setAdminSenderMapping(phone, collegeCode);
        }
      }
      const mapping = await getSenderInstitute(phone);
      return jsonResponse({
        phone: masked,
        collegeCode: mapping?.code || null,
        source: mapping?.source || null,
        updatedAt: mapping?.updatedAt || null,
      });
    }

    if (action === "google-drive-source" && request.method === "POST") {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can configure Google Drive sources." }, 403);
      }
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request." }, 400);
      const collegeCode = typeof body.collegeCode === "string" ? body.collegeCode.trim().toUpperCase() : "";
      if (!validInstituteCode(collegeCode)) return jsonResponse({ error: "Invalid institute code." }, 400);
      const rawFolder = typeof body.folder === "string" ? body.folder.trim() : "";
      const folderId = rawFolder.match(/^[A-Za-z0-9_-]{10,200}$/)?.[0] ||
        rawFolder.match(/^https:\/\/drive\.google\.com\/drive\/folders\/([A-Za-z0-9_-]{10,200})(?:[/?#]|$)/i)?.[1] ||
        "";
      if (rawFolder && !folderId) {
        return jsonResponse({ error: "Enter a Google Drive folder URL or folder ID." }, 400);
      }
      if (folderId && body.permissionConfirmed !== true) {
        return jsonResponse({ error: "Confirm the organization authorized read-only access to this Drive folder." }, 400);
      }
      const registry = await getInstituteRegistry();
      if (!registry.colleges.some((college) => college.code === collegeCode)) {
        return jsonResponse({ error: "Institute not found." }, 404);
      }
      const previousSource = registry.googleDriveSources[collegeCode];
      if (previousSource?.folderId && previousSource.folderId !== folderId &&
        process.env.RAG_INDEX_URL && process.env.RAG_INDEX_TOKEN) {
        await clearDriveRagIndex(collegeCode, previousSource.folderId);
      }
      if (folderId) {
        registry.googleDriveSources[collegeCode] = { folderId, permissionConfirmed: true };
      } else {
        delete registry.googleDriveSources[collegeCode];
      }
      await saveInstituteRegistry(registry);
      await appendAuditLog({
        collegeCode,
        actor: session.username,
        action: folderId ? "configure-google-drive-source" : "remove-google-drive-source",
        target: folderId || "none",
      });
      return jsonResponse({
        collegeCode,
        folderId,
        configured: Boolean(
          process.env.GOOGLE_DRIVE_CLIENT_ID &&
          process.env.GOOGLE_DRIVE_CLIENT_SECRET &&
          process.env.GOOGLE_DRIVE_REFRESH_TOKEN
        ),
      });
    }

    if (action === "google-drive-index-sync" && request.method === "POST") {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can sync the Google Drive search index." }, 403);
      }
      const body = await readJsonRequest(request);
      const collegeCode = typeof body?.collegeCode === "string" ? body.collegeCode.trim().toUpperCase() : "";
      if (!validInstituteCode(collegeCode)) return jsonResponse({ error: "Invalid institute code." }, 400);
      const registry = await getInstituteRegistry();
      const source = registry.googleDriveSources[collegeCode];
      if (!source?.folderId || source.permissionConfirmed !== true) {
        return jsonResponse({ error: "Save an authorized Google Drive folder before syncing the index." }, 409);
      }
      await triggerDriveIndexSync(url.origin, collegeCode, source.folderId);
      await appendAuditLog({
        collegeCode,
        actor: session.username,
        action: "sync-google-drive-search-index",
        target: source.folderId,
      });
      return jsonResponse({ queued: true }, 202);
    }

    if (action === "website-import-resync" && request.method === "POST") {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can start a website re-sync." }, 403);
      }
      const body = await readJsonRequest(request);
      const collegeCode = typeof body?.collegeCode === "string" ? body.collegeCode.toUpperCase() : "";
      const registry = await getInstituteRegistry();
      const source = registry.websiteSources[collegeCode];
      if (!source?.permissionConfirmed) {
        return jsonResponse({ error: "No permission-confirmed website is saved for this college." }, 404);
      }
      const job = await createWebsiteImportJob({
        collegeCode,
        sourceUrl: source.url,
        maxPages: source.maxPages,
        includeFiles: source.includeFiles,
        requestedBy: session.username,
        resync: true,
      });
      await triggerSiteImport(url.origin, job);
      return jsonResponse({ jobId: job.id, status: "queued" }, 202);
    }

    if (action === "website-import-jobs" && request.method === "GET") {
      const code = url.searchParams.get("collegeCode")?.toUpperCase();
      if (session.role !== "super_admin" && !session.collegeCode) {
        return jsonResponse({ error: "You cannot view imports for this college." }, 403);
      }
      const selectedCode = session.role === "super_admin" ? code : session.collegeCode;
      return jsonResponse({ jobs: (await listImportJobs(selectedCode)).map(safeImportJob) });
    }

    if (action === "website-import-job" && request.method === "GET") {
      const jobId = url.searchParams.get("jobId") || "";
      const job = await getImportJob(jobId);
      if (!job) return jsonResponse({ error: "Import job not found." }, 404);
      if (!canAccessCollege(session, job.collegeCode)) {
        return jsonResponse({ error: "You cannot view this import." }, 403);
      }
      return jsonResponse({ job: safeImportJob(job) });
    }

    if (action === "website-import-resume" && request.method === "POST") {
      if (session.role !== "super_admin") {
        return jsonResponse({ error: "Only a super admin can resume an import." }, 403);
      }
      const body = await readJsonRequest(request);
      const job = await getImportJob(body?.jobId);
      if (!job || !["paused", "failed", "queued", "requested", "running"].includes(job.status)) {
        return jsonResponse({ error: "This import cannot be resumed." }, 409);
      }
      if (job.status === "running" && Date.now() - job.updatedAt < 15 * 60 * 1000) {
        return jsonResponse({ error: "This import is still active. Try again after its checkpoint becomes stale." }, 409);
      }
      if (job.status === "requested") {
        if (job.permissionConfirmed !== true) {
          return jsonResponse({ error: "This request has no college permission confirmation." }, 403);
        }
        const registry = await getInstituteRegistry();
        registry.websiteSources[job.collegeCode] = {
          url: job.sourceUrl,
          maxPages: job.maxPages,
          includeFiles: job.includeFiles,
          weekly: false,
          permissionConfirmed: true,
        };
        await saveInstituteRegistry(registry);
      }
      job.status = "queued";
      job.errors = job.errors || [];
      await triggerSiteImport(url.origin, job);
      return jsonResponse({ jobId: job.id, status: "queued" }, 202);
    }

    if (action === "website-import-documents" && request.method === "GET") {
      const code = (url.searchParams.get("collegeCode") || "").toUpperCase();
      if (!canAccessCollege(session, code)) return jsonResponse({ error: "You cannot view this college." }, 403);
      const all = await listImportedDocuments(code);
      const status = url.searchParams.get("status");
      const category = url.searchParams.get("category");
      const search = (url.searchParams.get("search") || "").toLowerCase();
      const documents = all.filter((document) =>
        (!status || document.status === status) &&
        (!category || document.category === category) &&
        (!search || `${document.title} ${document.sourceUrl} ${document.category}`.toLowerCase().includes(search)),
      );
      return jsonResponse({ documents: documents.map(safeReviewDocument) });
    }

    if (action === "website-import-document" && request.method === "GET") {
      const code = (url.searchParams.get("collegeCode") || "").toUpperCase();
      const id = url.searchParams.get("documentId") || "";
      if (!canAccessCollege(session, code)) return jsonResponse({ error: "You cannot view this college." }, 403);
      const document = await getImportedDocument(code, id);
      if (!document) return jsonResponse({ error: "Imported document not found." }, 404);
      return jsonResponse({ document });
    }

    if (action === "website-import-review" && request.method === "POST") {
      const body = await readJsonRequest(request);
      const code = typeof body?.collegeCode === "string" ? body.collegeCode.toUpperCase() : "";
      const document = await getImportedDocument(code, body?.documentId);
      if (!document) return jsonResponse({ error: "Imported document not found." }, 404);
      if (!canAccessCollege(session, code) || !isWriter(session)) {
        return jsonResponse({ error: "You cannot edit this college's imported documents." }, 403);
      }
      const actionName = body.action;
      if (actionName === "edit") {
        const markdown = typeof body.markdown === "string" ? body.markdown.trim() : "";
        if (!markdown) return jsonResponse({ error: "Markdown content cannot be empty." }, 400);
        if (detectPossiblyPersonalData(markdown)) {
          return jsonResponse({ error: "Possible personal data detected. Remove it before saving or publishing." }, 400);
        }
        document.markdown = markdown;
        document.needsManualReview = false;
        document.contentHash = crypto.createHash("sha256").update(markdown).digest("hex");
        if (document.category === "notices") {
          if (body.expiresAt) {
            if (typeof body.expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.expiresAt)) {
              return jsonResponse({ error: "Expiry date must be a valid YYYY-MM-DD date." }, 400);
            }
            const expiry = new Date(`${body.expiresAt}T23:59:59.999Z`);
            if (Number.isNaN(expiry.getTime()) || expiry.toISOString().slice(0, 10) !== body.expiresAt) {
              return jsonResponse({ error: "Expiry date is invalid." }, 400);
            }
            document.expiresAt = expiry.getTime();
          } else {
            delete document.expiresAt;
          }
        } else if (body.expiresAt) {
          return jsonResponse({ error: "Expiry dates are only supported for notices." }, 400);
        }
        document.editedBy = session.username;
        document.editedAt = new Date().toISOString();
        await saveImportedDocument(document, null);
      } else if (actionName === "approve") {
        if (!document.markdown?.trim() || document.personalDataSkipped) {
          return jsonResponse({ error: "This document has no safe Markdown to publish. Edit it manually first." }, 400);
        }
        if (document.needsManualReview) {
          return jsonResponse({ error: "Review and save the Markdown before publishing." }, 400);
        }
        if (document.supersedes) {
          const previous = await getImportedDocument(code, document.supersedes);
          if (previous) {
            previous.supersededBy = document.id;
            previous.status = "superseded";
            await saveImportedDocument(previous, null);
          }
        }
        document.status = "approved";
        document.approvedBy = session.username;
        document.approvedAt = new Date().toISOString();
        await saveImportedDocument(document, null);
      } else if (actionName === "reject") {
        document.status = "rejected";
        document.rejectedBy = session.username;
        document.rejectedAt = new Date().toISOString();
        await saveImportedDocument(document, null);
      } else if (actionName === "restore") {
        if (document.status !== "superseded") {
          return jsonResponse({ error: "Only a previous version can be restored." }, 400);
        }
        const active = await listImportedDocuments(code);
        for (const other of active.filter((item) => item.sourceUrl === document.sourceUrl && item.id !== document.id)) {
          if (other.status === "approved" || other.status === "superseded") {
            other.status = "superseded";
            other.supersededBy = document.id;
            await saveImportedDocument(other, null);
          }
        }
        document.status = "approved";
        delete document.supersededBy;
        delete document.removedFromSourceAt;
        delete document.removedSourceUrls;
        document.restoredBy = session.username;
        document.restoredAt = new Date().toISOString();
        await saveImportedDocument(document, null);
      } else if (actionName === "delete") {
        await deleteImportedDocument(code, document.id);
        return jsonResponse({ ok: true });
      } else {
        return jsonResponse({ error: "Unknown review action." }, 400);
      }
      return jsonResponse({ document: safeReviewDocument(document) });
    }

    if (action === "website-import-bulk-approve" && request.method === "POST") {
      const body = await readJsonRequest(request);
      const code = typeof body?.collegeCode === "string" ? body.collegeCode.toUpperCase() : "";
      if (!canAccessCollege(session, code) || !isWriter(session)) {
        return jsonResponse({ error: "You cannot approve documents for this college." }, 403);
      }
      const documents = await listImportedDocuments(code);
      const selectedIds = Array.isArray(body.documentIds) ? new Set(body.documentIds) : null;
      let approved = 0;
      for (const document of documents) {
        if (document.status !== "pending_review" || document.needsManualReview ||
          document.personalDataSkipped || !document.markdown?.trim() ||
          (selectedIds && !selectedIds.has(document.id))) continue;
        document.status = "approved";
        document.approvedBy = session.username;
        document.approvedAt = new Date().toISOString();
        if (document.supersedes) {
          const previous = await getImportedDocument(code, document.supersedes);
          if (previous) {
            previous.status = "superseded";
            previous.supersededBy = document.id;
            await saveImportedDocument(previous, null);
          }
        }
        await saveImportedDocument(document, null);
        approved += 1;
      }
      return jsonResponse({ approved });
    }

    if (action === "website-import-download" && request.method === "GET") {
      const code = (url.searchParams.get("collegeCode") || "").toUpperCase();
      const id = url.searchParams.get("documentId") || "";
      if (!canAccessCollege(session, code)) return jsonResponse({ error: "You cannot download this college's document." }, 403);
      const document = await getImportedDocument(code, id);
      if (!document?.originalFilename) return jsonResponse({ error: "Original file not found." }, 404);
      const original = await getImportedOriginal(code, id, document.originalFilename);
      if (!original) return jsonResponse({ error: "Original file not found." }, 404);
      return new Response(original, {
        headers: {
          "Content-Type": document.originalMimeType || "application/octet-stream",
          "Content-Disposition": `attachment; filename="${document.originalFilename.replace(/["\\]/g, "_")}"`,
          "Content-Length": String(original.byteLength),
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (action === "institutes" && request.method === "GET") {
      const registry = await getInstituteRegistry();
      const visibleColleges = session.role === "super_admin"
        ? registry.colleges
        : registry.colleges.filter((college) => canAccessCollege(session, college.code));
      const results = await Promise.all(visibleColleges.map(async (college) => ({
        ...college,
        documents: (await listInstituteDocs(college.code, college.knowledgeSource)).map((doc) => doc.name),
      })));
      return jsonResponse({
        institutes: results.sort((a, b) => a.code.localeCompare(b.code)),
        phoneNumberIds: registry.phoneNumberIds,
        websiteSources: registry.websiteSources,
        liveWebsiteSources: registry.liveWebsiteSources,
        googleDriveSources: registry.googleDriveSources,
        googleDriveConfigured: Boolean(
          process.env.GOOGLE_DRIVE_CLIENT_ID &&
          process.env.GOOGLE_DRIVE_CLIENT_SECRET &&
          process.env.GOOGLE_DRIVE_REFRESH_TOKEN
        ),
        whatsappDisplayNumber: process.env.WHATSAPP_DISPLAY_NUMBER || "",
      });
    }

    if (action === "institutes" && request.method === "POST") {
      if (session.role !== "super_admin") return jsonResponse({ error: "Super admin access required." }, 403);
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      const code = typeof body?.code === "string" ? body.code.trim().toUpperCase() : "";
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      const branches = Array.isArray(body.branches)
        ? [...new Set(body.branches.map((branch) => String(branch).trim()).filter(Boolean))]
        : undefined;
      const hasWhatsAppConfig = Object.hasOwn(body, "whatsappDisplayNumber") ||
        Object.hasOwn(body, "whatsappPhoneNumberId");
      const whatsappNumberDigits = typeof body.whatsappDisplayNumber === "string"
        ? body.whatsappDisplayNumber.replace(/\D/g, "")
        : "";
      const whatsappPhoneNumberId = typeof body.whatsappPhoneNumberId === "string"
        ? body.whatsappPhoneNumberId.trim()
        : "";
      if (!validInstituteCode(code)) {
        return jsonResponse({ error: "Use a 2–12 character code containing only letters and numbers." }, 400);
      }
      if (name.length < 2 || name.length > 100) {
        return jsonResponse({ error: "Institute name must be between 2 and 100 characters." }, 400);
      }
      if (branches && (branches.length > 10 || branches.some((branch) => branch.length > 60))) {
        return jsonResponse({ error: "Configure at most 10 branches, each up to 60 characters." }, 400);
      }
      if (hasWhatsAppConfig) {
        const hasNumber = whatsappNumberDigits.length > 0;
        const hasPhoneNumberId = whatsappPhoneNumberId.length > 0;
        if (hasNumber !== hasPhoneNumberId) {
          return jsonResponse({ error: "Set both the WhatsApp number and Meta Phone Number ID, or clear both." }, 400);
        }
        if (hasNumber && (whatsappNumberDigits.length < 8 || whatsappNumberDigits.length > 15)) {
          return jsonResponse({ error: "Enter a WhatsApp number with country code (8–15 digits)." }, 400);
        }
        if (hasPhoneNumberId && !/^\d{5,20}$/.test(whatsappPhoneNumberId)) {
          return jsonResponse({ error: "Enter the numeric Phone Number ID from Meta WhatsApp Cloud API." }, 400);
        }
      }
      const registry = await getInstituteRegistry();
      const existing = registry.colleges.find((college) => college.code === code);
      if (hasWhatsAppConfig && whatsappPhoneNumberId) {
        const mappedCode = registry.phoneNumberIds[whatsappPhoneNumberId];
        if (mappedCode && mappedCode !== code) {
          return jsonResponse({ error: `That Phone Number ID is already assigned to ${mappedCode}.` }, 409);
        }
      }
      const college = existing || { code, name, knowledgeSource: `docs/${code}` };
      college.name = name;
      if (branches) college.branches = branches;
      if (!existing) registry.colleges.push(college);
      if (hasWhatsAppConfig) {
        for (const [phoneNumberId, mappedCode] of Object.entries(registry.phoneNumberIds)) {
          if (mappedCode === code) delete registry.phoneNumberIds[phoneNumberId];
        }
        if (whatsappNumberDigits && whatsappPhoneNumberId) {
          college.whatsappDisplayNumber = `+${whatsappNumberDigits}`;
          college.whatsappPhoneNumberId = whatsappPhoneNumberId;
          registry.phoneNumberIds[whatsappPhoneNumberId] = code;
        } else {
          delete college.whatsappDisplayNumber;
          delete college.whatsappPhoneNumberId;
        }
      }
      await saveInstituteRegistry(registry);
      return jsonResponse(college);
    }

    if (action === "documents" && request.method === "GET") {
      const code = (url.searchParams.get("code") || "").toUpperCase();
      if (!validInstituteCode(code)) return jsonResponse({ error: "Invalid institute code" }, 400);
      if (!canAccessCollege(session, code)) return jsonResponse({ error: "You cannot view this college." }, 403);
      const registry = await getInstituteRegistry();
      const college = registry.colleges.find((item) => item.code === code);
      if (!college) return jsonResponse({ error: "Institute not found" }, 404);
      return jsonResponse({
        documents: (await listInstituteDocs(code, college.knowledgeSource)).map((doc) => doc.name),
      });
    }

    if (action === "documents" && request.method === "POST") {
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      const code = typeof body?.code === "string" ? body.code.toUpperCase() : "";
      if (!validInstituteCode(code)) return jsonResponse({ error: "Invalid institute code" }, 400);
      if (!canAccessCollege(session, code) || !isWriter(session)) {
        return jsonResponse({ error: "You cannot edit this college's documents." }, 403);
      }
      const registry = await getInstituteRegistry();
      const college = registry.colleges.find((item) => item.code === code);
      if (!college) return jsonResponse({ error: "Institute not found" }, 404);
      try {
        getKnowledgeSourceKey(college.knowledgeSource);
      } catch {
        return jsonResponse({ error: "College knowledge source must be a safe path under docs/." }, 400);
      }
      if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > MAX_FILES_PER_UPLOAD) {
        return jsonResponse({ error: `Choose between 1 and ${MAX_FILES_PER_UPLOAD} .md or .txt files.` }, 400);
      }

      let totalBytes = 0;
      const files = [];
      for (const file of body.files) {
        if (!isSafeFilename(file?.name) || typeof file.content !== "string") {
          return jsonResponse({ error: "Only plain-text .md and .txt files with safe filenames are allowed." }, 400);
        }
        const bytes = Buffer.byteLength(file.content, "utf8");
        totalBytes += bytes;
        if (bytes > MAX_FILE_BYTES || totalBytes > MAX_TOTAL_BYTES) {
          return jsonResponse({ error: "Each file must be at most 250 KB; total upload must be at most 1 MB." }, 413);
        }
        files.push({ name: file.name, content: file.content });
      }

      for (const file of files) {
        await saveInstituteDoc(code, file.name, file.content, college.knowledgeSource);
      }
      return jsonResponse({ saved: files.map((file) => file.name) });
    }

    return jsonResponse({ error: "Not found" }, 404);
  } catch (error) {
    console.error("Admin API error", error);
    return jsonResponse({ error: "The request could not be completed." }, 500);
  }
};

export const config = { path: "/admin-api" };
