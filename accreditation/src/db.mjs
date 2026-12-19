// The only module with SQL. Every function is bound to one college_id and every statement
// filters on it, so one institute can never read or change another's records or files.

const COLLEGE_ID = /^[A-Z0-9]{2,12}$/;
const ID = /^[A-Za-z0-9_-]{1,100}$/;

export function assertCollegeId(collegeId) {
  if (typeof collegeId !== "string" || !COLLEGE_ID.test(collegeId)) throw new Error("A valid college_id is required.");
  return collegeId;
}
export function assertId(id) {
  if (typeof id !== "string" || !ID.test(id)) throw new Error("A valid id is required.");
  return id;
}

export function assertIndianPhone(phone) {
  if (typeof phone !== "string" || !/^\+91[6-9]\d{9}$/.test(phone)) throw new Error("Phone must be in +91XXXXXXXXXX format.");
  return phone;
}

const staffRow = (row) => row && {
  id: row.id, instituteId: row.institute_id, name: row.name, phone: row.phone, role: row.role,
  active: Boolean(row.active), addedBy: row.added_by, addedAt: row.added_at,
};

const parseRecord = (row) => row && { ...JSON.parse(row.doc), status: row.status };
const now = () => new Date().toISOString();

export function forCollege(env, collegeId) {
  const college = assertCollegeId(collegeId);
  const db = env.DB;

  return Object.freeze({
    collegeId: college,

    // ---- records
    async listRecords({ entityType = "", academicYear = "", status = "" } = {}) {
      const statuses = String(status || "").split(",").filter(Boolean);
      const { results } = await db.prepare(
        `SELECT doc, status FROM records WHERE college_id = ?
           AND (? = '' OR entity_type = ?) AND (? = '' OR academic_year = ?)
           ${statuses.length ? `AND status IN (${statuses.map(() => "?").join(",")})` : ""}
         ORDER BY updated_at DESC LIMIT 5000`,
      ).bind(college, entityType, entityType, academicYear, academicYear, ...statuses).all();
      return results.map(parseRecord);
    },
    async getRecord(id) {
      return parseRecord(await db.prepare("SELECT doc, status FROM records WHERE college_id = ? AND id = ?")
        .bind(college, assertId(id)).first());
    },
    async putRecord(record) {
      const id = assertId(record.id);
      const doc = { ...record, collegeCode: college, college_code: college };
      const createdAt = record.createdAt || now();
      const updatedAt = record.updatedAt || now();
      await db.prepare(
        `INSERT INTO records (id, college_id, entity_type, academic_year, status, doc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET entity_type = excluded.entity_type, academic_year = excluded.academic_year,
           status = excluded.status, doc = excluded.doc, updated_at = excluded.updated_at
         WHERE records.college_id = ?`,
      ).bind(id, college, String(record.entityType || ""), String(record.academicYear || ""), String(record.status || "pending"),
        JSON.stringify(doc), createdAt, updatedAt, college).run();
      const saved = await this.getRecord(id);
      if (!saved) throw new Error("That record id belongs to another institute.");
      return saved;
    },
    async deleteRecord(id) {
      await db.prepare("DELETE FROM records WHERE college_id = ? AND id = ?").bind(college, assertId(id)).run();
    },
    async countRecords(statuses) {
      const { results } = await db.prepare(
        `SELECT status, COUNT(*) AS n FROM records WHERE college_id = ? AND status IN (${statuses.map(() => "?").join(",")}) GROUP BY status`,
      ).bind(college, ...statuses).all();
      return Object.fromEntries(results.map((r) => [r.status, Number(r.n)]));
    },

    // ---- files (references only; bytes live in storage)
    async listFiles({ recordId = "", uploadStatus = "" } = {}) {
      const { results } = await db.prepare(
        `SELECT * FROM files WHERE college_id = ? AND (? = '' OR record_id = ?) AND (? = '' OR upload_status = ?)
         ORDER BY created_at DESC LIMIT 5000`,
      ).bind(college, recordId, recordId, uploadStatus, uploadStatus).all();
      return results;
    },
    async getFile(id) {
      return db.prepare("SELECT * FROM files WHERE college_id = ? AND id = ?").bind(college, assertId(id)).first();
    },
    /** True when the id is free or already ours (ids are global, so another college may hold it). */
    async canUseFileId(id) {
      const other = await db.prepare("SELECT 1 AS taken FROM files WHERE id = ? AND college_id <> ?").bind(assertId(id), college).first();
      return !other;
    },
    async putFile(row) {
      const id = assertId(row.id);
      await db.prepare(
        `INSERT INTO files (id, college_id, record_id, storage_type, file_id, path, name, mime_type, size, sha256,
           upload_status, upload_error, external_url, doc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET record_id = excluded.record_id, storage_type = excluded.storage_type,
           file_id = excluded.file_id, path = excluded.path, name = excluded.name, mime_type = excluded.mime_type,
           size = excluded.size, sha256 = excluded.sha256, upload_status = excluded.upload_status,
           upload_error = excluded.upload_error, external_url = excluded.external_url, doc = excluded.doc,
           updated_at = excluded.updated_at
         WHERE files.college_id = ?`,
      ).bind(id, college, row.record_id || null, row.storage_type, row.file_id || null, row.path, row.name, row.mime_type,
        Number(row.size || 0), row.sha256 || null, row.upload_status, row.upload_error || null, row.external_url || null,
        JSON.stringify(row.doc || {}), row.created_at || now(), now(), college).run();
      const saved = await this.getFile(id);
      if (!saved) throw new Error("That file id belongs to another institute.");
      return saved;
    },
    async updateFileDoc(id, { doc, recordId }) {
      await db.prepare(
        `UPDATE files SET doc = COALESCE(?, doc), record_id = COALESCE(?, record_id), updated_at = ?
         WHERE college_id = ? AND id = ?`,
      ).bind(doc ? JSON.stringify(doc) : null, recordId || null, now(), college, assertId(id)).run();
      return this.getFile(id);
    },
    async deleteFile(id) {
      await db.prepare("DELETE FROM files WHERE college_id = ? AND id = ?").bind(college, assertId(id)).run();
    },

    // ---- staff members (WhatsApp access list)
    async listStaff() {
      const { results } = await db.prepare("SELECT * FROM staff_members WHERE institute_id = ? ORDER BY active DESC, name").bind(college).all();
      return results.map(staffRow);
    },
    async getStaff(id) {
      return staffRow(await db.prepare("SELECT * FROM staff_members WHERE institute_id = ? AND id = ?").bind(college, assertId(id)).first());
    },
    async putStaff({ id, name, phone, role, active = true, addedBy, addedAt }) {
      const memberId = assertId(id);
      const cleanPhone = assertIndianPhone(phone);
      if (!["staff", "naac_coordinator"].includes(role)) throw new Error("role must be staff or naac_coordinator.");
      const cleanName = String(name || "").trim().slice(0, 100);
      if (!cleanName) throw new Error("A staff name is required.");
      const clash = await db.prepare("SELECT id FROM staff_members WHERE institute_id = ? AND phone = ? AND id <> ?")
        .bind(college, cleanPhone, memberId).first();
      if (clash) throw new Error("This WhatsApp number is already in the staff list.");
      await db.prepare(
        `INSERT INTO staff_members (id, institute_id, name, phone, role, active, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, phone = excluded.phone, role = excluded.role, active = excluded.active
         WHERE staff_members.institute_id = ?`,
      ).bind(memberId, college, cleanName, cleanPhone, role, active ? 1 : 0, String(addedBy || "admin").slice(0, 100),
        addedAt || now(), college).run();
      const saved = await this.getStaff(memberId);
      if (!saved) throw new Error("That staff id belongs to another institute.");
      return saved;
    },
    async deleteStaff(id) {
      await db.prepare("DELETE FROM staff_members WHERE institute_id = ? AND id = ?").bind(college, assertId(id)).run();
    },

    // ---- storage settings
    async getStorageConfig() {
      return (await db.prepare("SELECT * FROM storage_config WHERE college_id = ?").bind(college).first())
        || { college_id: college, storage_type: "r2", shared_drive_id: null, root_folder: "NAAC Evidence" };
    },
    async setStorageConfig({ storageType, sharedDriveId, rootFolder }) {
      await db.prepare(
        `INSERT INTO storage_config (college_id, storage_type, shared_drive_id, root_folder, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(college_id) DO UPDATE SET storage_type = excluded.storage_type, shared_drive_id = excluded.shared_drive_id,
           root_folder = excluded.root_folder, updated_at = excluded.updated_at`,
      ).bind(college, storageType, sharedDriveId || null, rootFolder || "NAAC Evidence", now()).run();
      return this.getStorageConfig();
    },
  });
}

export async function listCollegesWithRecords(env) {
  const { results } = await env.DB.prepare("SELECT DISTINCT college_id FROM records").all();
  return results.map((r) => r.college_id);
}

/**
 * Active memberships for one WhatsApp number (the number comes from the WhatsApp payload, checked
 * server-side). Used by the webhook to decide staff / coordinator / Q&A-only.
 */
export async function activeStaffByPhone(env, phone) {
  const { results } = await env.DB.prepare("SELECT * FROM staff_members WHERE phone = ? AND active = 1")
    .bind(assertIndianPhone(phone)).all();
  return results.map(staffRow);
}
