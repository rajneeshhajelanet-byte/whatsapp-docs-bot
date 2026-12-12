import crypto from "node:crypto";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { STARTER_FRAMEWORKS } from "./framework-seeds.mjs";
import { AUDIT_RECORD_TYPES } from "./accreditation-model.mjs";
import {
  appendAuditLog,
  getAuditEvidenceFile,
  getFrameworkAsset,
  listAuditEvidence,
  listAuditRecords,
  listFrameworks,
  saveAuditExport,
  saveFramework,
} from "./accreditation-store.mjs";

const MAPPING_OPERATIONS = new Set(["count", "sum", "percent"]);
const EVIDENCE_ZIP_MIME = "application/zip";
const EXCEL_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export async function seedStarterFrameworks() {
  const frameworks = await listFrameworks();
  const existing = new Set(frameworks.map((framework) => framework.id));
  for (const framework of STARTER_FRAMEWORKS) {
    if (!existing.has(framework.id)) await saveFramework(framework);
  }
  return listFrameworks();
}

export function validateFramework(input) {
  if (!input || typeof input !== "object") throw new Error("Framework configuration is required.");
  const code = String(input.code || "").trim();
  const version = String(input.version || "").trim();
  const name = String(input.name || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{1,63}$/.test(code)) throw new Error("Framework code is invalid.");
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/.test(version)) throw new Error("Framework version is invalid.");
  if (name.length < 2 || name.length > 120) throw new Error("Framework name must be 2–120 characters.");
  if (!Array.isArray(input.mappings) || input.mappings.length > 300) {
    throw new Error("Framework mappings must be an array of at most 300 metrics.");
  }
  const seen = new Set();
  const mappings = input.mappings.map((mapping) => {
    const id = String(mapping.id || "").trim();
    const label = String(mapping.label || "").trim();
    const cellAddress = String(mapping.cellAddress || "").trim().toUpperCase();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || seen.has(id)) {
      throw new Error("Every framework metric needs a unique, safe id.");
    }
    if (!label || label.length > 160) throw new Error(`Metric ${id} needs a label.`);
    if (!AUDIT_RECORD_TYPES.includes(mapping.entityType)) throw new Error(`Metric ${id} has an unsupported data source.`);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(String(mapping.field || ""))) {
      throw new Error(`Metric ${id} has an invalid data field.`);
    }
    if (!MAPPING_OPERATIONS.has(mapping.operation)) throw new Error(`Metric ${id} has an unsupported formula.`);
    if (cellAddress && !/^[A-Z]{1,3}\$?\d{1,7}$/.test(cellAddress)) {
      throw new Error(`Metric ${id} has an invalid Excel cell address.`);
    }
    seen.add(id);
    return {
      id,
      label,
      entityType: mapping.entityType,
      field: mapping.field,
      operation: mapping.operation,
      equalsValue: mapping.equalsValue ?? true,
      requiredEvidenceTypes: Array.isArray(mapping.requiredEvidenceTypes)
        ? [...new Set(mapping.requiredEvidenceTypes.map((item) => String(item).trim()).filter(Boolean).slice(0, 20))]
        : [],
      worksheet: String(mapping.worksheet || "").slice(0, 100),
      cellAddress,
      owner: String(mapping.owner || "").slice(0, 100),
      reminderDays: Math.max(0, Math.min(365, Number(mapping.reminderDays) || 0)),
      notes: String(mapping.notes || "").slice(0, 1000),
      allowStudentPersonalData: mapping.allowStudentPersonalData === true,
    };
  });
  return {
    id: `${code.toLowerCase()}-${version.toLowerCase()}`,
    code,
    version,
    name,
    status: input.status === "active" ? "active" : "draft",
    draftNotice: String(input.draftNotice || "Draft mapping - verify against the current official template/manual before use."),
    mappings,
    template: input.template && typeof input.template === "object"
      ? { name: String(input.template.name || "").slice(0, 120), mimeType: EXCEL_MIME }
      : null,
    createdBy: String(input.createdBy || "").slice(0, 100),
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function metricValue(mapping, records) {
  const values = records
    .map((record) => record.data?.[mapping.field])
    .filter((value) => value !== null && value !== undefined && value !== "");
  if (mapping.operation === "count") return values.length ? values.length : null;
  if (mapping.operation === "sum") {
    if (!values.length) return null;
    return values.reduce((total, value) => total + (Number.isFinite(Number(value)) ? Number(value) : 0), 0);
  }
  if (!values.length) return null;
  if (values.every((value) => typeof value === "boolean" || value === "true" || value === "false")) {
    const matching = values.filter((value) => String(value) === String(mapping.equalsValue)).length;
    return Number(((matching / values.length) * 100).toFixed(2));
  }
  const numeric = values.map(Number).filter(Number.isFinite);
  return numeric.length
    ? Number((numeric.reduce((sum, value) => sum + value, 0) / numeric.length).toFixed(2))
    : null;
}

function evidenceForRecord(record, approvedEvidence) {
  return (record.evidenceIds || [])
    .map((id) => approvedEvidence.find((evidence) => evidence.id === id))
    .filter(Boolean);
}

function hasRequiredEvidence(mapping, records, approvedEvidence) {
  if (!mapping.requiredEvidenceTypes.length) return true;
  const attached = records.flatMap((record) => evidenceForRecord(record, approvedEvidence));
  return mapping.requiredEvidenceTypes.every((required) =>
    attached.some((evidence) => evidence.evidenceType === required));
}

export async function calculateReadiness(collegeCode, academicYear, framework) {
  const records = (await listAuditRecords(collegeCode, { academicYear, status: "approved" }))
    .filter((record) => !record.supersededBy);
  const evidence = await listAuditEvidence(collegeCode, { status: "approved" });
  const metrics = framework.mappings.map((mapping) => {
    const matching = records.filter((record) => record.entityType === mapping.entityType);
    const value = metricValue(mapping, matching);
    const hasData = matching.length > 0 && value !== null;
    const hasEvidence = hasRequiredEvidence(mapping, matching, evidence);
    const missing = [];
    if (!hasData) missing.push("data");
    if (mapping.requiredEvidenceTypes.length && !hasEvidence) missing.push("evidence");
    return {
      ...mapping,
      value,
      recordCount: matching.length,
      evidenceComplete: hasEvidence,
      complete: missing.length === 0,
      missing,
      reminderAt: mapping.reminderDays
        ? new Date(new Date(framework.createdAt || Date.now()).getTime() + mapping.reminderDays * 86400000).toISOString()
        : null,
    };
  });
  const completeMetrics = metrics.filter((metric) => metric.complete).length;
  return {
    collegeCode,
    academicYear,
    frameworkId: framework.id,
    frameworkName: framework.name,
    frameworkVersion: framework.version,
    draftNotice: framework.draftNotice,
    readinessPercent: metrics.length ? Math.round((completeMetrics / metrics.length) * 100) : 0,
    completeMetrics,
    totalMetrics: metrics.length,
    metrics,
    missing: metrics.filter((metric) => !metric.complete).map((metric) => ({
      metricId: metric.id,
      label: metric.label,
      missing: metric.missing,
      owner: metric.owner,
      reminderAt: metric.reminderAt,
    })),
  };
}

function safeEvidenceName(name) {
  return String(name || "evidence")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "-")
    .slice(0, 100);
}

function approvedMetricRecords(mapping, records) {
  return records.filter((record) =>
    record.status === "approved" && !record.supersededBy && record.entityType === mapping.entityType);
}

function narrativeFor(framework, academicYear, results) {
  return [
    "# DRAFT - review before submission",
    "",
    `Framework: ${framework.name} (${framework.version})`,
    `Academic year: ${academicYear}`,
    "",
    "This draft is generated only from approved accreditation records. Verify all definitions and claims against the current official framework before submission.",
    "",
    ...results.map((result) => {
      const descriptions = result.entityType === "students" || result.entityType === "higher_studies"
        ? []
        : result.records.flatMap((record) =>
          ["description", "report", "outcomes", "practice", "objective", "purpose", "summary"]
            .map((field) => record.data?.[field])
            .filter((value) => typeof value === "string" && value.trim())
            .map((value) => value.trim().slice(0, 2000)));
      return [
        `## ${result.label}`,
        "",
        `Recorded value: ${result.value ?? "No approved data"}`,
        "",
        `Owner: ${result.owner || "Unassigned"}`,
        result.notes || "",
        ...descriptions.map((description) => `- ${description}`),
      ].filter(Boolean).join("\n");
    }),
    "",
  ].join("\n");
}

export async function generateAccreditationExports({
  collegeCode,
  academicYear,
  framework,
  createdBy,
}) {
  const readiness = await calculateReadiness(collegeCode, academicYear, framework);
  const records = (await listAuditRecords(collegeCode, { academicYear, status: "approved" }))
    .filter((record) => !record.supersededBy);
  const evidence = await listAuditEvidence(collegeCode, { status: "approved" });
  const metrics = framework.mappings.map((mapping) => {
    const matching = approvedMetricRecords(mapping, records);
    return {
      ...mapping,
      value: metricValue(mapping, matching),
      records: matching,
    };
  });
  let workbook;
  if (framework.template?.name) {
    const template = await getFrameworkAsset(framework.id, framework.template.name);
    if (!template) throw new Error("The framework template file is missing.");
    workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(template);
  } else {
    workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Draft metrics");
  }
  let worksheet = workbook.worksheets[0];
  if (!worksheet) worksheet = workbook.addWorksheet("Draft metrics");
  for (const metric of metrics) {
    if (!metric.cellAddress) continue;
    const target = metric.worksheet ? workbook.getWorksheet(metric.worksheet) : worksheet;
    if (!target) throw new Error(`Worksheet "${metric.worksheet}" is missing for metric ${metric.id}.`);
    target.getCell(metric.cellAddress).value = metric.value;
  }
  if (!framework.template?.name) {
    worksheet.getCell("A1").value = "DRAFT - verify against official template";
    worksheet.getCell("A2").value = "Metric";
    worksheet.getCell("B2").value = "Value";
    metrics.forEach((metric, index) => {
      worksheet.getCell(index + 3, 1).value = metric.label;
      worksheet.getCell(index + 3, 2).value = metric.value;
    });
  }
  const excelBytes = Buffer.from(await workbook.xlsx.writeBuffer());
  const evidenceIndex = [];
  const zip = new JSZip();
  const includedEvidence = new Map();
  let zipBytesTotal = 0;
  for (const metric of metrics) {
    for (const record of metric.records) {
      for (const item of evidenceForRecord(record, evidence)) {
        if (item.containsStudentPersonalData && !metric.allowStudentPersonalData) {
          evidenceIndex.push({
            metricId: metric.id,
            recordId: record.id,
            evidenceId: item.id,
            excluded: "contains student personal data",
          });
          continue;
        }
        if (includedEvidence.has(item.id)) {
          evidenceIndex.push({
            metricId: metric.id,
            recordId: record.id,
            evidenceId: item.id,
            filePath: includedEvidence.get(item.id),
          });
          continue;
        }
        const bytes = await getAuditEvidenceFile(collegeCode, item.id);
        if (!bytes) continue;
        zipBytesTotal += bytes.byteLength;
        if (zipBytesTotal > 50 * 1024 * 1024) {
          throw new Error("Evidence ZIP exceeds 50 MB. Generate smaller year/framework batches.");
        }
        const filePath = `${safeEvidenceName(metric.id)}/${safeEvidenceName(item.originalFilename)}`;
        zip.file(filePath, bytes);
        includedEvidence.set(item.id, filePath);
        evidenceIndex.push({
          metricId: metric.id,
          recordId: record.id,
          evidenceId: item.id,
          filePath,
        });
      }
    }
  }
  zip.file("index.json", JSON.stringify({
    framework: { id: framework.id, name: framework.name, version: framework.version },
    collegeCode,
    academicYear,
    generatedAt: new Date().toISOString(),
    items: evidenceIndex,
  }, null, 2));
  const zipBytes = await zip.generateAsync({ type: "nodebuffer" });
  const narrative = narrativeFor(framework, academicYear, metrics);
  const exportId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const outputs = [
    { suffix: "report.xlsx", mimeType: EXCEL_MIME, bytes: excelBytes },
    { suffix: "evidence.zip", mimeType: EVIDENCE_ZIP_MIME, bytes: zipBytes },
    { suffix: "narrative.md", mimeType: "text/markdown; charset=utf-8", bytes: Buffer.from(narrative) },
  ];
  const saved = [];
  for (const output of outputs) {
    const item = {
      id: `${exportId}-${output.suffix.replace(/\W/g, "-")}`,
      collegeCode,
      college_code: collegeCode,
      academicYear,
      academic_year: academicYear,
      frameworkId: framework.id,
      frameworkVersion: framework.version,
      filename: `${collegeCode}-${academicYear}-${framework.version}-${output.suffix}`,
      mimeType: output.mimeType,
      createdBy,
      created_by: createdBy,
      createdAt,
      readinessPercent: readiness.readinessPercent,
    };
    await saveAuditExport(item, output.bytes);
    saved.push(item);
  }
  await appendAuditLog({
    collegeCode,
    actor: createdBy,
    action: "generate-accreditation-exports",
    frameworkId: framework.id,
    academicYear,
    exportIds: saved.map((item) => item.id),
  });
  return { readiness, exports: saved };
}
