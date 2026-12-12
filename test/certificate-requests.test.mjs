import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import ExcelJS from "exceljs";
import {
  getCertificateRequest,
  getStudentsByPhone,
  deleteCertificateRequest,
  deletePlacementNotice,
  deleteScholarshipScheme,
  deleteStudent,
  listPlacementNotices,
  listScholarshipSchemes,
  savePlacementNotice,
  saveScholarshipScheme,
  saveCertificateRequest,
  saveStudent,
} from "../netlify/functions/lib/college-services-store.mjs";
import {
  getActiveVerifiedStudent,
  clearCertificateAuth,
  handleCertificateMessage,
} from "../netlify/functions/lib/certificate-requests.mjs";
import { createAdminSession, deleteAdminSession } from "../netlify/functions/lib/data.mjs";
import { deleteAuditLogEntry, listAuditLog } from "../netlify/functions/lib/accreditation-store.mjs";
import adminApi from "../netlify/functions/admin.mjs";
import { handlePlacementMessage } from "../netlify/functions/lib/placements.mjs";

const collegeCode = `T${Date.now().toString(36).toUpperCase()}`;
const phone = `9198${Date.now().toString().slice(-8)}`;
const studentA = { collegeCode, rollNo: "R101", dob: "2005-01-02", name: "Demo One", mobile: phone };
const studentB = { collegeCode, rollNo: "R102", dob: "2005-03-04", name: "Demo Two", mobile: phone };

async function message(text, options = {}) {
  return handleCertificateMessage({
    collegeCode,
    phone,
    text,
    enabled: true,
    language: "en",
    ...options,
  });
}

async function verifyStudent(rollNo, dob, now = Date.now()) {
  await message("certificate", { now });
  await message("I consent", { replyId: "certificate:consent:yes", now });
  await message(rollNo, { now });
  return message(dob, { now });
}

test("certificate requests verify only sender-linked students and bind tickets to that student", async () => {
  const savedA = await saveStudent(studentA);
  const savedB = await saveStudent(studentB);
  let ticket = "";
  try {
    const unregistered = await handleCertificateMessage({
      collegeCode,
      phone: "919700000001",
      text: "certificate",
      enabled: true,
      language: "en",
    });
    assert.match(unregistered.text, /not registered/u);
    assert.deepEqual((await getStudentsByPhone(collegeCode, phone)).map((item) => item.id).sort(), [savedA.id, savedB.id].sort());

    const consent = await message("certificate");
    assert.equal(consent.interactive.options[0].id, "certificate:consent:yes");
    await message("I consent", { replyId: "certificate:consent:yes" });
    await message("R102");
    const selectedSibling = await message("2005-03-04");
    assert.equal(selectedSibling.interactive.type, "list");
    assert.equal((await getActiveVerifiedStudent(collegeCode, phone)).id, savedB.id);

    const purposePrompt = await message("Bonafide certificate");
    assert.match(purposePrompt.text, /purpose/u);
    const submitted = await message("For bank education loan");
    const ticketMatch = submitted.text.match(/DBIT-REQ-\d{4,6}|[A-Z0-9]+-REQ-\d{4,6}/u);
    assert.ok(ticketMatch);
    ticket = ticketMatch[0];
    assert.equal((await getCertificateRequest(collegeCode, ticket)).studentId, savedB.id);

    const ownerStatus = await message(`status ${ticket}`);
    assert.match(ownerStatus.text, /New/u);

    await clearCertificateAuth(collegeCode, phone);
    const reverify = await verifyStudent("R101", "2005-01-02");
    assert.equal(reverify.interactive.type, "list");
    const siblingStatus = await message(`status ${ticket}`);
    assert.match(siblingStatus.text, /not found/u);
    assert.equal((await getActiveVerifiedStudent(collegeCode, phone)).id, savedA.id);
  } finally {
    if (ticket) await deleteCertificateRequest(collegeCode, ticket);
    await clearCertificateAuth(collegeCode, phone);
    await deleteStudent(collegeCode, studentA.rollNo);
    await deleteStudent(collegeCode, studentB.rollNo);
  }
});

test("three failed DOB checks lock the sender for 30 minutes and sessions expire after 15 minutes", async () => {
  const student = await saveStudent(studentA);
  try {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await message("certificate");
      await message("I consent", { replyId: "certificate:consent:yes" });
      await message("R101");
      const reply = await message("2005-09-09");
      if (attempt < 3) assert.match(reply.text, /did not match/u);
      else assert.match(reply.text, /30 minutes/u);
    }
    const locked = await message("certificate");
    assert.match(locked.text, /30 minutes/u);

    await clearCertificateAuth(collegeCode, phone);
    const now = Date.now();
    await verifyStudent("R101", "2005-01-02", now);
    assert.equal((await getActiveVerifiedStudent(collegeCode, phone, now + 14 * 60 * 1000)).id, student.id);
    assert.equal(await getActiveVerifiedStudent(collegeCode, phone, now + 16 * 60 * 1000), null);
  } finally {
    await clearCertificateAuth(collegeCode, phone);
    await deleteStudent(collegeCode, studentA.rollNo);
  }
});

test("certificate settings and request APIs enforce college scope and viewer read-only access", async () => {
  const collegeAdminToken = crypto.randomBytes(32).toString("base64url");
  const viewerToken = crypto.randomBytes(32).toString("base64url");
  const ticket = `${collegeCode}-REQ-12345`;
  await createAdminSession(collegeAdminToken, Date.now() + 60_000, {
    username: "test-college-admin",
    role: "college_admin",
    collegeCode: "DBIT",
  });
  await createAdminSession(viewerToken, Date.now() + 60_000, {
    username: "test-viewer",
    role: "viewer",
    collegeCode: "DBIT",
  });
  await saveCertificateRequest({
    ticket, collegeCode: "DBIT", studentId: "demo-student", rollNo: "R101", name: "Demo Student",
    phone, requestType: "Bonafide certificate", purpose: "Test", status: "New", remarks: "",
    language: "en", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const postHeaders = (token) => ({
    cookie: `admin_session=${encodeURIComponent(token)}`,
    origin: "http://localhost",
    "content-type": "application/json",
  });
  try {
    const crossCollege = await adminApi(new Request(
      "http://localhost/admin-api?action=certificate-requests&collegeCode=ABC",
      { headers: { cookie: `admin_session=${encodeURIComponent(collegeAdminToken)}` } },
    ));
    assert.equal(crossCollege.status, 400);

    const viewerEdit = await adminApi(new Request("http://localhost/admin-api?action=certificate-requests", {
      method: "POST",
      headers: postHeaders(viewerToken),
      body: JSON.stringify({ collegeCode: "DBIT", ticket, status: "In process" }),
    }));
    assert.equal(viewerEdit.status, 403);
  } finally {
    await deleteCertificateRequest("DBIT", ticket);
    await deleteAdminSession(collegeAdminToken);
    await deleteAdminSession(viewerToken);
  }
});

test("super admin can import a scoped workbook roster without exposing the workbook in the response", async () => {
  const token = crypto.randomBytes(32).toString("base64url");
  const rollNo = `Z${Date.now().toString().slice(-8)}`;
  const testPhone = "919000000000";
  await createAdminSession(token, Date.now() + 60_000, {
    username: "test-super-admin",
    role: "super_admin",
  });
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Students");
  sheet.addRow(["roll_no", "dob", "name", "mobile", "branch", "current_year", "father_mobile"]);
  sheet.addRow([rollNo, "2005-01-02", "Disposable Test Student", testPhone, "Computer Engineering", "2", "919000000001"]);
  const bytes = await workbook.xlsx.writeBuffer();
  const form = new FormData();
  form.set("collegeCode", "DBIT");
  form.set("file", new Blob([bytes]), "test-roster.xlsx");
  let auditEntry;
  try {
    const response = await adminApi(new Request("http://localhost/admin-api?action=certificate-roster", {
      method: "POST",
      headers: {
        cookie: `admin_session=${encodeURIComponent(token)}`,
        origin: "http://localhost",
      },
      body: form,
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { imported: 1 });
    const students = await getStudentsByPhone("DBIT", testPhone);
    assert.equal(students[0].rollNo, rollNo);
    assert.deepEqual(students[0].phones.map((item) => item.relation).sort(), ["father", "student"]);
    auditEntry = (await listAuditLog("DBIT")).find((item) =>
      item.actor === "test-super-admin" && item.action === "import-certificate-student-roster");
  } finally {
    if (auditEntry) await deleteAuditLogEntry(auditEntry);
    await deleteStudent("DBIT", rollNo);
    await deleteAdminSession(token);
  }
});

test("certificate status changes persist before notifying the student's WhatsApp number", async () => {
  const token = crypto.randomBytes(32).toString("base64url");
  const ticket = `DBIT-REQ-${crypto.randomInt(100000, 999999)}`;
  const previous = {
    phoneNumberId: process.env.PHONE_NUMBER_ID,
    whatsappToken: process.env.WHATSAPP_TOKEN,
  };
  const originalFetch = globalThis.fetch;
  let sentMessage;
  await createAdminSession(token, Date.now() + 60_000, {
    username: "test-college-admin",
    role: "college_admin",
    collegeCode: "DBIT",
  });
  await saveCertificateRequest({
    ticket, collegeCode: "DBIT", studentId: "demo-student", rollNo: "R101", name: "Demo Student",
    phone, requestType: "Bonafide certificate", purpose: "Test", status: "New", remarks: "",
    language: "en", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  process.env.PHONE_NUMBER_ID = "test-phone-number-id";
  process.env.WHATSAPP_TOKEN = "test-token";
  globalThis.fetch = async (_url, options) => {
    const saved = await getCertificateRequest("DBIT", ticket);
    assert.equal(saved.status, "In process");
    sentMessage = JSON.parse(options.body);
    return new Response("{}", { status: 200 });
  };
  let auditEntry;
  try {
    const response = await adminApi(new Request("http://localhost/admin-api?action=certificate-requests", {
      method: "POST",
      headers: {
        cookie: `admin_session=${encodeURIComponent(token)}`,
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({ collegeCode: "DBIT", ticket, status: "In process" }),
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.notificationSent, true);
    assert.equal(result.request.phone, undefined);
    assert.equal(sentMessage.to, phone);
    assert.match(sentMessage.text.body, /In process/u);
    auditEntry = (await listAuditLog("DBIT")).find((item) =>
      item.actor === "test-college-admin" &&
      item.action === "update-certificate-request" &&
      item.target === ticket);
  } finally {
    globalThis.fetch = originalFetch;
    await deleteCertificateRequest("DBIT", ticket);
    await deleteAdminSession(token);
    if (auditEntry) await deleteAuditLogEntry(auditEntry);
    for (const [key, value] of Object.entries({
      PHONE_NUMBER_ID: previous.phoneNumberId,
      WHATSAPP_TOKEN: previous.whatsappToken,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("scholarship access requires consent and sender-bound verification, then returns only configured schemes", async () => {
  const student = await saveStudent(studentA);
  const scheme = await saveScholarshipScheme({
    collegeCode,
    name: "State Merit Grant",
    eligibility: "Maharashtra domicile and family income below the notified limit.",
    requiredDocuments: ["Income certificate", "Domicile certificate"],
  });
  const additionalSchemes = [];
  for (let index = 0; index < 9; index += 1) {
    additionalSchemes.push(await saveScholarshipScheme({
      collegeCode,
      name: `A Scheme ${index}`,
      eligibility: "Test eligibility.",
      requiredDocuments: [],
    }));
  }
  try {
    const unregistered = await handleCertificateMessage({
      collegeCode,
      phone: "919700000002",
      text: "scholarships",
      scholarshipsEnabled: true,
      language: "en",
    });
    assert.match(unregistered.text, /not registered/u);

    await clearCertificateAuth(collegeCode, phone);
    const consent = await message("scholarships", { scholarshipsEnabled: true });
    assert.equal(consent.interactive.options[0].id, "scholarship:consent:yes");
    const rollPrompt = await message("I consent", {
      replyId: "scholarship:consent:yes",
      scholarshipsEnabled: true,
    });
    assert.match(rollPrompt.text, /roll number/u);
    await message("R101", { scholarshipsEnabled: true });
    const schemes = await message("2005-01-02", { scholarshipsEnabled: true });
    assert.equal(schemes.interactive.options.length, 10);
    assert.equal(schemes.interactive.options[9].id, "scholarship:more:9");
    const secondPage = await message("More schemes", {
      replyId: "scholarship:more:9",
      scholarshipsEnabled: true,
    });
    assert.equal(secondPage.interactive.options[0].id, `scholarship:scheme:${scheme.id}`);

    const details = await message(scheme.name, {
      replyId: `scholarship:scheme:${scheme.id}`,
      scholarshipsEnabled: true,
    });
    assert.match(details.text, /State Merit Grant/u);
    assert.match(details.text, /Income certificate/u);
    assert.equal((await getActiveVerifiedStudent(collegeCode, phone)).id, student.id);

    const disabled = await message("scholarships", { scholarshipsEnabled: false });
    assert.match(disabled.text, /unavailable/u);
    assert.ok((await listScholarshipSchemes(collegeCode)).some((item) => item.id === scheme.id));
  } finally {
    await clearCertificateAuth(collegeCode, phone);
    await deleteScholarshipScheme(collegeCode, scheme.id);
    for (const item of additionalSchemes) await deleteScholarshipScheme(collegeCode, item.id);
    await deleteStudent(collegeCode, studentA.rollNo);
  }
});

test("scholarship administration is college-scoped and viewers cannot edit schemes", async () => {
  const collegeAdminToken = crypto.randomBytes(32).toString("base64url");
  const viewerToken = crypto.randomBytes(32).toString("base64url");
  await createAdminSession(collegeAdminToken, Date.now() + 60_000, {
    username: "test-scholarship-admin",
    role: "college_admin",
    collegeCode: "DBIT",
  });
  await createAdminSession(viewerToken, Date.now() + 60_000, {
    username: "test-scholarship-viewer",
    role: "viewer",
    collegeCode: "DBIT",
  });
  let scheme;
  let auditEntries = [];
  const headers = (token) => ({
    cookie: `admin_session=${encodeURIComponent(token)}`,
    origin: "http://localhost",
    "content-type": "application/json",
  });
  try {
    const create = await adminApi(new Request("http://localhost/admin-api?action=scholarship-schemes", {
      method: "POST",
      headers: headers(collegeAdminToken),
      body: JSON.stringify({
        collegeCode: "DBIT",
        name: "MahaDBT Test",
        eligibility: "Scheme-specific eligibility applies.",
        requiredDocuments: ["Income certificate"],
      }),
    }));
    assert.equal(create.status, 201);
    scheme = (await create.json()).scheme;

    const crossCollege = await adminApi(new Request(
      "http://localhost/admin-api?action=scholarship-schemes&collegeCode=ABC",
      { headers: { cookie: `admin_session=${encodeURIComponent(collegeAdminToken)}` } },
    ));
    assert.equal(crossCollege.status, 400);

    const viewerEdit = await adminApi(new Request("http://localhost/admin-api?action=scholarship-schemes", {
      method: "POST",
      headers: headers(viewerToken),
      body: JSON.stringify({
        collegeCode: "DBIT",
        name: "Unauthorized",
        eligibility: "Not allowed.",
        requiredDocuments: [],
      }),
    }));
    assert.equal(viewerEdit.status, 403);

    const read = await adminApi(new Request("http://localhost/admin-api?action=scholarship-schemes&collegeCode=DBIT", {
      headers: { cookie: `admin_session=${encodeURIComponent(viewerToken)}` },
    }));
    assert.equal(read.status, 200);
    assert.ok((await read.json()).schemes.some((item) => item.id === scheme.id));
  } finally {
    if (scheme) await deleteScholarshipScheme("DBIT", scheme.id);
    await deleteAdminSession(collegeAdminToken);
    await deleteAdminSession(viewerToken);
    auditEntries = (await listAuditLog("DBIT")).filter((item) =>
      ["create-scholarship-scheme", "update-scholarship-scheme", "delete-scholarship-scheme"]
        .includes(item.action) && item.actor === "test-scholarship-admin");
    for (const entry of auditEntries) await deleteAuditLogEntry(entry);
  }
});

test("placements require consent and sender-bound verification before showing active notices", async () => {
  const student = await saveStudent(studentA);
  const notice = await savePlacementNotice({
    collegeCode,
    company: "Example Engineering",
    role: "Graduate Trainee",
    eligibility: "Final-year Computer Engineering students with no active backlogs.",
    deadline: "",
    applicationUrl: "https://careers.example.com/apply",
  });
  const expiredNotice = await savePlacementNotice({
    collegeCode,
    company: "Closed Company",
    role: "Trainee",
    eligibility: "Not available.",
    deadline: "2000-01-01",
  });
  const send = (text, options = {}) => handlePlacementMessage({
    collegeCode,
    phone,
    text,
    enabled: true,
    language: "en",
    ...options,
  });
  try {
    const unregistered = await handlePlacementMessage({
      collegeCode,
      phone: "919700000003",
      text: "placements",
      enabled: true,
      language: "en",
    });
    assert.match(unregistered.text, /not registered/u);

    await clearCertificateAuth(collegeCode, phone);
    const consent = await send("placements");
    assert.equal(consent.interactive.options[0].id, "placements:consent:yes");
    const rollPrompt = await send("I consent", { replyId: "placements:consent:yes" });
    assert.match(rollPrompt.text, /roll number/u);
    await send("R101");
    const noticeMenu = await send("2005-01-02");
    assert.deepEqual(noticeMenu.interactive.options.map((item) => item.id), [`placements:notice:${notice.id}`]);
    assert.equal((await getActiveVerifiedStudent(collegeCode, phone)).id, student.id);

    const details = await send("Example Engineering - Graduate Trainee", {
      replyId: `placements:notice:${notice.id}`,
    });
    assert.match(details.text, /no active backlogs/u);
    assert.match(details.text, /https:\/\/careers\.example\.com\/apply/u);

    const switchedOff = await send("placements", { enabled: false });
    assert.match(switchedOff.text, /unavailable/u);
    const stored = await listPlacementNotices(collegeCode);
    assert.ok(stored.some((item) => item.id === expiredNotice.id));
  } finally {
    await clearCertificateAuth(collegeCode, phone);
    await deletePlacementNotice(collegeCode, notice.id);
    await deletePlacementNotice(collegeCode, expiredNotice.id);
    await deleteStudent(collegeCode, studentA.rollNo);
  }
});

test("placement notice admin APIs enforce college scope and viewer read-only access", async () => {
  const collegeAdminToken = crypto.randomBytes(32).toString("base64url");
  const viewerToken = crypto.randomBytes(32).toString("base64url");
  await createAdminSession(collegeAdminToken, Date.now() + 60_000, {
    username: "test-placement-admin",
    role: "college_admin",
    collegeCode: "DBIT",
  });
  await createAdminSession(viewerToken, Date.now() + 60_000, {
    username: "test-placement-viewer",
    role: "viewer",
    collegeCode: "DBIT",
  });
  let notice;
  const headers = (token) => ({
    cookie: `admin_session=${encodeURIComponent(token)}`,
    origin: "http://localhost",
    "content-type": "application/json",
  });
  try {
    const create = await adminApi(new Request("http://localhost/admin-api?action=placement-notices", {
      method: "POST",
      headers: headers(collegeAdminToken),
      body: JSON.stringify({
        collegeCode: "DBIT",
        company: "Test Placement Co",
        role: "Analyst",
        eligibility: "Final-year students.",
        deadline: "",
        applicationUrl: "",
      }),
    }));
    assert.equal(create.status, 201);
    notice = (await create.json()).notice;

    const crossCollege = await adminApi(new Request(
      "http://localhost/admin-api?action=placement-notices&collegeCode=ABC",
      { headers: { cookie: `admin_session=${encodeURIComponent(collegeAdminToken)}` } },
    ));
    assert.equal(crossCollege.status, 400);

    const viewerEdit = await adminApi(new Request("http://localhost/admin-api?action=placement-notices", {
      method: "POST",
      headers: headers(viewerToken),
      body: JSON.stringify({
        collegeCode: "DBIT",
        company: "Unauthorized",
        role: "Role",
        eligibility: "Not allowed.",
      }),
    }));
    assert.equal(viewerEdit.status, 403);

    const read = await adminApi(new Request("http://localhost/admin-api?action=placement-notices&collegeCode=DBIT", {
      headers: { cookie: `admin_session=${encodeURIComponent(viewerToken)}` },
    }));
    assert.equal(read.status, 200);
    assert.ok((await read.json()).notices.some((item) => item.id === notice.id));
  } finally {
    if (notice) await deletePlacementNotice("DBIT", notice.id);
    await deleteAdminSession(collegeAdminToken);
    await deleteAdminSession(viewerToken);
    const auditEntries = (await listAuditLog("DBIT")).filter((item) =>
      ["create-placement-notice", "update-placement-notice", "delete-placement-notice"]
        .includes(item.action) && item.actor === "test-placement-admin");
    for (const entry of auditEntries) await deleteAuditLogEntry(entry);
  }
});
