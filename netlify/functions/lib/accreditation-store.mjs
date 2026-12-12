import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getDataStore, getLocalDataDirectory } from "./data.mjs";

const STORE = "whatsapp-docs-accreditation";

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function jsonKey(prefix, ...parts) {
  return `${prefix}/${parts.map((part) => encodeURIComponent(part)).join("/")}.json`;
}

function binaryKey(prefix, ...parts) {
  return `${prefix}/${parts.map((part) => encodeURIComponent(part)).join("/")}.bin`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function removeFile(file) {
  try {
    await fs.unlink(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function getJson(key) {
  const store = await getDataStore(STORE);
  return store
    ? store.get(key, { type: "json" })
    : readJson(getLocalDataDirectory("accreditation", key));
}

async function setJson(key, value) {
  const store = await getDataStore(STORE);
  if (store) return store.setJSON(key, value);
  return writeJson(getLocalDataDirectory("accreditation", key), value);
}

async function listJson(prefix) {
  const store = await getDataStore(STORE);
  if (store) {
    const { blobs = [] } = await store.list({ prefix });
    const values = await Promise.all(blobs.map((blob) => store.get(blob.key, { type: "json" })));
    return values.filter(Boolean);
  }
  const directory = getLocalDataDirectory("accreditation", prefix);
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const values = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const value = await readJson(path.join(directory, entry.name));
    if (value) values.push(value);
  }
  return values;
}

async function deleteKey(key) {
  const store = await getDataStore(STORE);
  if (store) return store.delete(key);
  return removeFile(getLocalDataDirectory("accreditation", key));
}

export async function saveAuditRecord(record) {
  return setJson(jsonKey("records", record.collegeCode, record.id), record);
}

export async function getAuditRecord(collegeCode, id) {
  return getJson(jsonKey("records", collegeCode, id));
}

export async function listAuditRecords(collegeCode, filters = {}) {
  const records = await listJson(`records/${encodeURIComponent(collegeCode)}/`);
  return records
    .filter((record) =>
      (!filters.entityType || record.entityType === filters.entityType) &&
      (!filters.academicYear || record.academicYear === filters.academicYear) &&
      (!filters.status || record.status === filters.status),
    )
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export async function deleteAuditRecord(collegeCode, id) {
  return deleteKey(jsonKey("records", collegeCode, id));
}

export async function saveAuditEvidence(evidence, bytes) {
  await setJson(jsonKey("evidence", evidence.collegeCode, evidence.id), evidence);
  if (bytes) {
    const key = binaryKey("evidence-files", evidence.collegeCode, evidence.id);
    const store = await getDataStore(STORE);
    if (store) await store.set(key, bytes, { metadata: { contentType: evidence.mimeType } });
    else {
      const file = getLocalDataDirectory("accreditation", key);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
    }
  }
}

export async function getAuditEvidence(collegeCode, id) {
  return getJson(jsonKey("evidence", collegeCode, id));
}

export async function deleteAuditEvidence(collegeCode, id) {
  const metadata = await getAuditEvidence(collegeCode, id);
  if (!metadata) return false;
  await deleteKey(jsonKey("evidence", collegeCode, id));
  await deleteKey(binaryKey("evidence-files", collegeCode, id));
  return true;
}

export async function listAuditEvidence(collegeCode, filters = {}) {
  return (await listJson(`evidence/${encodeURIComponent(collegeCode)}/`))
    .filter((item) =>
      (!filters.recordId || item.recordId === filters.recordId) &&
      (!filters.status || item.status === filters.status),
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function getAuditEvidenceFile(collegeCode, id) {
  const key = binaryKey("evidence-files", collegeCode, id);
  const store = await getDataStore(STORE);
  if (store) {
    const result = await store.get(key, { type: "arrayBuffer" });
    return result ? Buffer.from(result) : null;
  }
  try {
    return await fs.readFile(getLocalDataDirectory("accreditation", key));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function saveFramework(framework) {
  return setJson(jsonKey("frameworks", framework.id), framework);
}

export async function getFramework(id) {
  return getJson(jsonKey("frameworks", id));
}

export async function deleteFramework(id) {
  return deleteKey(jsonKey("frameworks", id));
}

export async function listFrameworks() {
  return (await listJson("frameworks/")).sort((a, b) =>
    `${a.name} ${a.version}`.localeCompare(`${b.name} ${b.version}`));
}

export async function saveFrameworkAsset(frameworkId, name, mimeType, bytes) {
  const key = binaryKey("framework-assets", frameworkId, name);
  const store = await getDataStore(STORE);
  if (store) return store.set(key, bytes, { metadata: { contentType: mimeType } });
  const file = getLocalDataDirectory("accreditation", key);
  await fs.mkdir(path.dirname(file), { recursive: true });
  return fs.writeFile(file, bytes);
}

export async function getFrameworkAsset(frameworkId, name) {
  const key = binaryKey("framework-assets", frameworkId, name);
  const store = await getDataStore(STORE);
  if (store) {
    const result = await store.get(key, { type: "arrayBuffer" });
    return result ? Buffer.from(result) : null;
  }
  try {
    return await fs.readFile(getLocalDataDirectory("accreditation", key));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function saveAuditUser(user) {
  return setJson(jsonKey("users", user.username.toLowerCase()), user);
}

export async function getAuditUser(username) {
  return getJson(jsonKey("users", String(username).toLowerCase()));
}

export async function listAuditUsers() {
  return (await listJson("users/")).sort((a, b) => a.username.localeCompare(b.username));
}

export async function deleteAuditUser(username) {
  return deleteKey(jsonKey("users", String(username).toLowerCase()));
}

export async function saveStaffPhoneMapping(phone, username) {
  return setJson(jsonKey("staff-phones", hash(phone)), { username });
}

export async function deleteStaffPhoneMapping(phone) {
  return deleteKey(jsonKey("staff-phones", hash(phone)));
}

export async function getAuditUserByPhone(phone) {
  const mapping = await getJson(jsonKey("staff-phones", hash(phone)));
  if (!mapping) return null;
  const user = await getAuditUser(mapping.username);
  return user?.role === "staff" && user.enabled !== false && user.phone === phone ? user : null;
}

export async function saveAuditExport(exportRecord, bytes) {
  await setJson(jsonKey("exports", exportRecord.collegeCode, exportRecord.id), exportRecord);
  const key = binaryKey("export-files", exportRecord.collegeCode, exportRecord.id);
  const store = await getDataStore(STORE);
  if (store) return store.set(key, bytes, { metadata: { contentType: exportRecord.mimeType } });
  const file = getLocalDataDirectory("accreditation", key);
  await fs.mkdir(path.dirname(file), { recursive: true });
  return fs.writeFile(file, bytes);
}

export async function listAuditExports(collegeCode) {
  return (await listJson(`exports/${encodeURIComponent(collegeCode)}/`))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function deleteAuditExport(collegeCode, id) {
  const metadataKey = jsonKey("exports", collegeCode, id);
  const fileKey = binaryKey("export-files", collegeCode, id);
  await deleteKey(metadataKey);
  await deleteKey(fileKey);
}

export async function getAuditExportFile(collegeCode, id) {
  const key = binaryKey("export-files", collegeCode, id);
  const store = await getDataStore(STORE);
  if (store) {
    const result = await store.get(key, { type: "arrayBuffer" });
    return result ? Buffer.from(result) : null;
  }
  try {
    return await fs.readFile(getLocalDataDirectory("accreditation", key));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function appendAuditLog(entry) {
  const id = crypto.randomUUID();
  return setJson(jsonKey("audit-log", entry.collegeCode || "global", id), {
    ...entry,
    id,
    college_code: entry.collegeCode || null,
    created_by: entry.actor || "system",
    createdAt: new Date().toISOString(),
  });
}

export async function listAuditLog(collegeCode) {
  const global = await listJson("audit-log/global/");
  const scoped = collegeCode
    ? await listJson(`audit-log/${encodeURIComponent(collegeCode)}/`)
    : [];
  return [...global, ...scoped].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function deleteAuditLogEntry(entry) {
  return deleteKey(jsonKey("audit-log", entry.collegeCode || "global", entry.id));
}
