import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getDataStore, getLocalDataDirectory } from "./data.mjs";
import { accreditationRemoteConfigured, remoteBytes, remoteCall, remoteUpload } from "./accreditation-remote.mjs";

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

// ---------------------------------------------------------------------------------------------
// Records + evidence. Once the accreditation Worker is configured AND the one-time migration has
// finished (or ACCREDITATION_BACKEND=worker), they live in D1 + the college's own storage and
// Blobs is no longer read for them. Until then the original Blobs/local backend below is used.
// ---------------------------------------------------------------------------------------------

const MIGRATION_STATE_KEY = "migration/state.json";
let backendCache = { value: null, at: 0 };

export class EvidenceUploadError extends Error {
  constructor(message, evidence) {
    super(message);
    this.name = "EvidenceUploadError";
    this.evidence = evidence;
  }
}

export async function getMigrationState() {
  return (await getJson(MIGRATION_STATE_KEY)) || { status: "not_started" };
}

export async function setMigrationState(state) {
  backendCache = { value: null, at: 0 };
  return setJson(MIGRATION_STATE_KEY, { ...state, updatedAt: new Date().toISOString() });
}

/** True when records/evidence are served by the Worker (D1 + college storage). */
export async function accreditationUsesWorker() {
  if (!accreditationRemoteConfigured()) return false;
  if (process.env.ACCREDITATION_BACKEND === "worker") return true;
  if (process.env.ACCREDITATION_BACKEND === "blobs") return false;
  if (backendCache.value !== null && Date.now() - backendCache.at < 60_000) return backendCache.value;
  const state = await getMigrationState();
  backendCache = { value: state.status === "completed", at: Date.now() };
  return backendCache.value;
}

export function recordTitle(record) {
  const data = record?.data || {};
  return String(data.title || data.program_name || data.name || data.partner || data.survey_name ||
    data.company || data.category || data.item_type || record?.entityType || "untitled").slice(0, 100);
}

// ---- legacy (Blobs / local files) backend, also read by the one-time migration
export const legacyStore = {
  async saveRecord(record) {
    return setJson(jsonKey("records", record.collegeCode, record.id), record);
  },
  async getRecord(collegeCode, id) {
    return getJson(jsonKey("records", collegeCode, id));
  },
  async listRecords(collegeCode) {
    return listJson(`records/${encodeURIComponent(collegeCode)}/`);
  },
  async deleteRecord(collegeCode, id) {
    return deleteKey(jsonKey("records", collegeCode, id));
  },
  async saveEvidence(evidence, bytes) {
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
  },
  async getEvidence(collegeCode, id) {
    return getJson(jsonKey("evidence", collegeCode, id));
  },
  async listEvidence(collegeCode) {
    return listJson(`evidence/${encodeURIComponent(collegeCode)}/`);
  },
  async deleteEvidence(collegeCode, id) {
    await deleteKey(jsonKey("evidence", collegeCode, id));
    await deleteKey(binaryKey("evidence-files", collegeCode, id));
  },
  async getEvidenceFile(collegeCode, id) {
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
  },
  /** College codes that have legacy records or evidence (Blobs lists keys flat by prefix). */
  async listCollegeCodes(fallbackCodes = []) {
    const store = await getDataStore(STORE);
    if (!store) return fallbackCodes;
    const codes = new Set();
    for (const prefix of ["records/", "evidence/"]) {
      const { blobs = [] } = await store.list({ prefix });
      for (const blob of blobs) codes.add(decodeURIComponent(blob.key.split("/")[1] || ""));
    }
    return [...codes].filter(Boolean);
  },
};

export async function saveAuditRecord(record) {
  if (await accreditationUsesWorker()) {
    return (await remoteCall("records/put", { method: "POST", body: { collegeId: record.collegeCode, record } })).record;
  }
  await legacyStore.saveRecord(record);
  return record;
}

export async function getAuditRecord(collegeCode, id) {
  if (await accreditationUsesWorker()) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(id || ""))) return null;
    return (await remoteCall("records/one", { query: { collegeId: collegeCode, id } })).record;
  }
  return legacyStore.getRecord(collegeCode, id);
}

export async function listAuditRecords(collegeCode, filters = {}) {
  const records = await accreditationUsesWorker()
    ? (await remoteCall("records", { query: { collegeId: collegeCode, entityType: filters.entityType, academicYear: filters.academicYear, status: filters.status } })).records
    : await legacyStore.listRecords(collegeCode);
  const statuses = String(filters.status || "").split(",").filter(Boolean);
  return records
    .filter((record) =>
      (!filters.entityType || record.entityType === filters.entityType) &&
      (!filters.academicYear || record.academicYear === filters.academicYear) &&
      (!statuses.length || statuses.includes(record.status)),
    )
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export async function deleteAuditRecord(collegeCode, id) {
  if (await accreditationUsesWorker()) {
    await remoteCall("records/delete", { method: "POST", body: { collegeId: collegeCode, id } });
    return;
  }
  return legacyStore.deleteRecord(collegeCode, id);
}

/**
 * Save evidence metadata, and the file when bytes are given. Returns the saved evidence with
 * uploadStatus "uploaded". Throws EvidenceUploadError (carrying the failed evidence row) when the
 * file did not reach storage, so callers never report "saved" for a failed upload.
 * options.record (the linked record) names the storage folder: <year>/<record type>/<record title>.
 */
// Fields the Worker derives from its files row; never stored inside the evidence doc itself.
const FILE_ROW_FIELDS = ["uploadStatus", "uploadError", "storageType", "path", "externalUrl", "size", "sha256"];

export async function saveAuditEvidence(input, bytes, { record } = {}) {
  const evidence = { ...input };
  if (await accreditationUsesWorker()) {
    for (const field of FILE_ROW_FIELDS) delete evidence[field];
    if (!bytes) {
      const { file } = await remoteCall("files/update", { method: "POST", body: { collegeId: evidence.collegeCode, id: evidence.id, doc: evidence, recordId: evidence.recordId } });
      return file;
    }
    const result = await remoteUpload({
      collegeId: evidence.collegeCode,
      id: evidence.id,
      name: evidence.originalFilename,
      mimeType: evidence.mimeType,
      academicYear: record?.academicYear || evidence.academicYear,
      entityType: record?.entityType || evidence.entityType,
      recordTitle: record ? recordTitle(record) : evidence.recordTitle,
      recordId: evidence.recordId,
      doc: evidence,
    }, bytes);
    if (!result.ok) throw new EvidenceUploadError(result.error, result.file || { ...evidence, uploadStatus: "failed", uploadError: result.error });
    return result.file;
  }
  const saved = bytes
    ? { ...evidence, size: bytes.byteLength, uploadStatus: "uploaded", uploadError: null, storageType: "netlify_blobs", sha256: hash(bytes) }
    : evidence;
  await legacyStore.saveEvidence(saved, bytes);
  return saved;
}

export async function getAuditEvidence(collegeCode, id) {
  if (await accreditationUsesWorker()) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(id || ""))) return null;
    return (await remoteCall("files/one", { query: { collegeId: collegeCode, id } })).file;
  }
  return legacyStore.getEvidence(collegeCode, id);
}

export async function deleteAuditEvidence(collegeCode, id) {
  const metadata = await getAuditEvidence(collegeCode, id);
  if (!metadata) return false;
  if (await accreditationUsesWorker()) await remoteCall("files/delete", { method: "POST", body: { collegeId: collegeCode, id } });
  else await legacyStore.deleteEvidence(collegeCode, id);
  return true;
}

export async function listAuditEvidence(collegeCode, filters = {}) {
  const items = await accreditationUsesWorker()
    ? (await remoteCall("files", { query: { collegeId: collegeCode, recordId: filters.recordId } })).files
    : await legacyStore.listEvidence(collegeCode);
  return items
    .filter((item) =>
      (!filters.recordId || item.recordId === filters.recordId) &&
      (!filters.status || item.status === filters.status),
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function getAuditEvidenceFile(collegeCode, id) {
  if (await accreditationUsesWorker()) return remoteBytes(collegeCode, id);
  return legacyStore.getEvidenceFile(collegeCode, id);
}

/** Short-lived (5 min) view link from the Worker, or null on the legacy backend. */
export async function getAuditEvidenceLink(collegeCode, id) {
  if (!(await accreditationUsesWorker())) return null;
  return remoteCall("files/link", { method: "POST", body: { collegeId: collegeCode, id, expiresInSeconds: 300 } });
}

// ---- per-institute evidence storage (Google Shared Drive or private R2), held by the Worker
export async function getEvidenceStorageConfig(collegeCode) {
  if (!accreditationRemoteConfigured()) return { storageType: "netlify_blobs", configurable: false };
  return { ...(await remoteCall("storage", { query: { collegeId: collegeCode } })), configurable: true };
}

export async function setEvidenceStorageConfig(collegeCode, { storageType, sharedDriveId, rootFolder }) {
  return remoteCall("storage", { method: "POST", body: { collegeId: collegeCode, storageType, sharedDriveId, rootFolder } });
}

export async function testEvidenceStorage(collegeCode) {
  return remoteCall("storage/test", { method: "POST", body: { collegeId: collegeCode } });
}

// ---- small WhatsApp conversation state (staff sessions, coordinator lists); strong consistency
async function stateStore() {
  return getDataStore(STORE, { consistency: "strong" });
}

export async function getWhatsAppState(kind, phone) {
  const key = jsonKey("wa-state", kind, hash(String(phone).replace(/\D/g, ""))); // +91… and 91… are one person
  const store = await stateStore();
  return store ? store.get(key, { type: "json" }) : readJson(getLocalDataDirectory("accreditation", key));
}

export async function setWhatsAppState(kind, phone, value) {
  const key = jsonKey("wa-state", kind, hash(String(phone).replace(/\D/g, ""))); // +91… and 91… are one person
  const store = await stateStore();
  if (store) return store.setJSON(key, value);
  return writeJson(getLocalDataDirectory("accreditation", key), value);
}

export async function deleteWhatsAppState(kind, phone) {
  const key = jsonKey("wa-state", kind, hash(String(phone).replace(/\D/g, ""))); // +91… and 91… are one person
  const store = await stateStore();
  if (store) return store.delete(key);
  return removeFile(getLocalDataDirectory("accreditation", key));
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

// Staff members (WhatsApp access list) when the accreditation Worker is not configured.
export const legacyStaffStore = {
  async list() {
    return listJson("staff-members/");
  },
  async save(member) {
    return setJson(jsonKey("staff-members", member.id), member);
  },
  async remove(id) {
    return deleteKey(jsonKey("staff-members", id));
  },
};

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
