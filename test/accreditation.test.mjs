import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import {
  appendAuditLog,
  deleteAuditEvidence,
  deleteAuditExport,
  deleteAuditLogEntry,
  deleteAuditRecord,
  deleteFramework,
  getAuditExportFile,
  listAuditEvidence,
  listAuditExports,
  listAuditLog,
  listAuditRecords,
  saveAuditEvidence,
  saveAuditRecord,
  saveFramework,
  saveFrameworkAsset,
} from "../netlify/functions/lib/accreditation-store.mjs";
import { calculateReadiness, generateAccreditationExports, validateFramework } from "../netlify/functions/lib/accreditation-service.mjs";
import { validateAuditRecord } from "../netlify/functions/lib/accreditation-model.mjs";
import { receiveWhatsAppEvidence } from "../netlify/functions/lib/whatsapp-evidence.mjs";
import { createAdminSession, deleteAdminSession } from "../netlify/functions/lib/data.mjs";
import auditApi from "../netlify/functions/audit.mjs";

const collegeCode = `T${Date.now().toString(36).toUpperCase()}`;
const academicYear = "2025-2026";
const frameworkA = validateFramework({
  code: "TEST-ACCREDITATION",
  name: "Test accreditation",
  version: `v1-${Date.now()}`,
  mappings: [{
    id: "program-metric",
    label: "Programs recorded",
    entityType: "programs",
    field: "program_name",
    operation: "count",
    requiredEvidenceTypes: ["program-list"],
    worksheet: "Summary",
    cellAddress: "B4",
    owner: "IQAC",
    notes: "Draft test mapping",
  }],
});
const frameworkB = validateFramework({
  ...frameworkA,
  version: `${frameworkA.version}-next`,
});

async function cleanup(recordIds, evidenceIds, frameworks, exports) {
  for (const id of recordIds) await deleteAuditRecord(collegeCode, id);
  for (const id of evidenceIds) await deleteAuditEvidence(collegeCode, id);
  for (const item of exports) await deleteAuditExport(collegeCode, item.id);
  for (const framework of frameworks) await deleteFramework(framework.id);
  const logs = await listAuditLog(collegeCode);
  for (const entry of logs.filter((item) =>
    item.frameworkId === frameworkA.id || item.frameworkId === frameworkB.id ||
    (item.action === "generate-accreditation-exports" && item.collegeCode === collegeCode))) {
    await deleteAuditLogEntry(entry);
  }
}

test("framework versions reuse approved neutral data and readiness identifies missing evidence", async () => {
  const records = [];
  const evidenceIds = [];
  const exports = [];
  try {
    await saveFramework(frameworkA);
    await saveFramework(frameworkB);
    const approved = validateAuditRecord({
      id: crypto.randomUUID(),
      collegeCode,
      academicYear,
      entityType: "programs",
      data: { program_name: "Computer Engineering" },
      createdBy: "iqac",
      status: "approved",
      evidenceIds: [],
    });
    const pending = validateAuditRecord({
      id: crypto.randomUUID(),
      collegeCode,
      academicYear,
      entityType: "programs",
      data: { program_name: "Pending Program" },
      createdBy: "iqac",
      status: "pending",
      evidenceIds: [],
    });
    records.push(approved.id, pending.id);
    await saveAuditRecord(approved);
    await saveAuditRecord(pending);

    const first = await calculateReadiness(collegeCode, academicYear, frameworkA);
    const second = await calculateReadiness(collegeCode, academicYear, frameworkB);
    assert.equal(first.readinessPercent, 0);
    assert.deepEqual(first.missing[0].missing, ["evidence"]);
    assert.equal(first.metrics[0].value, 1);
    assert.equal(second.metrics[0].value, first.metrics[0].value);

    const evidence = {
      id: crypto.randomUUID(),
      collegeCode,
      recordId: approved.id,
      evidenceType: "program-list",
      originalFilename: "program-list.pdf",
      mimeType: "application/pdf",
      size: 12,
      createdBy: "iqac",
      createdAt: new Date().toISOString(),
      status: "approved",
      containsStudentPersonalData: false,
    };
    evidenceIds.push(evidence.id);
    approved.evidenceIds.push(evidence.id);
    await saveAuditRecord(approved);
    await saveAuditEvidence(evidence, Buffer.from("sample-evidence"));

    const completed = await calculateReadiness(collegeCode, academicYear, frameworkB);
    assert.equal(completed.readinessPercent, 100);
    assert.equal(completed.metrics[0].value, 1, "pending records must not count");
  } finally {
    await cleanup(records, evidenceIds, [frameworkA, frameworkB], exports);
  }
});

test("Excel report fills mapped cells and exports only approved records", async () => {
  const records = [];
  const evidenceIds = [];
  const exports = [];
  try {
    await saveFramework(frameworkA);
    const template = new ExcelJS.Workbook();
    const worksheet = template.addWorksheet("Summary");
    worksheet.getCell("B4").value = "template placeholder";
    const templateBytes = Buffer.from(await template.xlsx.writeBuffer());
    await saveFrameworkAsset(
      frameworkA.id,
      "official-template.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      templateBytes,
    );
    frameworkA.template = { name: "official-template.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
    await saveFramework(frameworkA);

    const approved = validateAuditRecord({
      id: crypto.randomUUID(),
      collegeCode,
      academicYear,
      entityType: "programs",
      data: { program_name: "Civil Engineering" },
      createdBy: "admin",
      status: "approved",
      evidenceIds: [],
    });
    const pending = validateAuditRecord({
      id: crypto.randomUUID(),
      collegeCode,
      academicYear,
      entityType: "programs",
      data: { program_name: "Unapproved Program" },
      createdBy: "admin",
      status: "pending",
      evidenceIds: [],
    });
    records.push(approved.id, pending.id);
    await saveAuditRecord(approved);
    await saveAuditRecord(pending);

    const generated = await generateAccreditationExports({
      collegeCode,
      academicYear,
      framework: frameworkA,
      createdBy: "admin",
    });
    exports.push(...generated.exports);
    const report = generated.exports.find((item) => item.filename.endsWith(".xlsx"));
    const reportBytes = await getAuditExportFile(collegeCode, report.id);
    const resultWorkbook = new ExcelJS.Workbook();
    await resultWorkbook.xlsx.load(reportBytes);
    assert.equal(resultWorkbook.getWorksheet("Summary").getCell("B4").value, 1);

    const zipExport = generated.exports.find((item) => item.filename.endsWith(".zip"));
    const zipBytes = await getAuditExportFile(collegeCode, zipExport.id);
    const zip = await JSZip.loadAsync(zipBytes);
    const index = JSON.parse(await zip.file("index.json").async("text"));
    assert.equal(index.academicYear, academicYear);
  } finally {
    await cleanup(records, evidenceIds, [frameworkA], exports);
  }
});

test("unknown WhatsApp numbers cannot upload audit evidence", async () => {
  const result = await receiveWhatsAppEvidence({
    type: "image",
    image: { id: "not-downloaded", mime_type: "image/jpeg", caption: "Sports Day 2026" },
  }, `999${Date.now()}`);
  assert.equal(result.reply, "I can answer questions, but I can't accept files.");
});

test("college-scoped accounts cannot request another college's records", async () => {
  const token = crypto.randomBytes(32).toString("base64url");
  await createAdminSession(token, Date.now() + 60_000, {
    username: "scoped-admin-test",
    role: "college_admin",
    collegeCode,
  });
  try {
    const response = await auditApi(new Request(
      `http://localhost/audit-api?action=records&collegeCode=${encodeURIComponent(`${collegeCode}X`)}`,
      { headers: { cookie: `admin_session=${encodeURIComponent(token)}` } },
    ));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /college scope/u);
  } finally {
    await deleteAdminSession(token);
  }
});

test("viewer accounts cannot create or edit accreditation records", async () => {
  const token = crypto.randomBytes(32).toString("base64url");
  await createAdminSession(token, Date.now() + 60_000, {
    username: "scoped-viewer-test",
    role: "viewer",
    collegeCode,
  });
  try {
    const response = await auditApi(new Request("http://localhost/audit-api?action=records", {
      method: "POST",
      headers: {
        cookie: `admin_session=${encodeURIComponent(token)}`,
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        collegeCode,
        academicYear,
        entityType: "programs",
        data: { program_name: "Unauthorized Program" },
      }),
    }));
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /read-only/iu);
  } finally {
    await deleteAdminSession(token);
  }
});
