import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getDataStore, getLocalDataDirectory } from "./data.mjs";

const STORE = "whatsapp-docs-students";
const STUDENT_SEED = path.join(process.cwd(), "students.json");

function hash(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function key(prefix, ...parts) {
  return `${prefix}/${parts.map((part) => encodeURIComponent(String(part))).join("/")}.json`;
}

export function normalizeStudentPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  const normalized = digits.length === 10
    ? `91${digits}`
    : digits.length === 11 && digits.startsWith("0")
      ? `91${digits.slice(1)}`
      : digits;
  return /^[1-9]\d{9,14}$/u.test(normalized) ? normalized : "";
}

export function validateStudent(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Student record must be an object.");
  }
  const collegeCode = String(input.collegeCode || input.college_code || "").toUpperCase();
  const rollNo = String(input.rollNo || input.roll_no || "").trim().toUpperCase();
  const dobValue = input.dob instanceof Date
    ? input.dob.toISOString().slice(0, 10)
    : String(input.dob || "").trim();
  const dob = /^\d{4}-\d{2}-\d{2}$/u.test(dobValue) &&
    !Number.isNaN(new Date(`${dobValue}T00:00:00.000Z`).getTime()) &&
    new Date(`${dobValue}T00:00:00.000Z`).toISOString().slice(0, 10) === dobValue
    ? dobValue
    : "";
  if (!/^[A-Z0-9][A-Z0-9/-]{1,39}$/u.test(rollNo)) throw new Error("Student roll number is invalid.");
  if (!dob) throw new Error("Student date of birth must use YYYY-MM-DD.");
  if (!/^[A-Z0-9]{2,12}$/u.test(collegeCode)) throw new Error("Student college code is invalid.");

  const phones = Array.isArray(input.phones || input.mobiles) ? (input.phones || input.mobiles) : [];
  const normalizedPhones = phones.map((item) => {
    const phone = normalizeStudentPhone(typeof item === "string" ? item : item?.number || item?.phone);
    if (!phone) throw new Error(`Student ${rollNo} has an invalid mobile number.`);
    return {
      number: phone,
      relation: String(typeof item === "string" ? "student" : item?.relation || "student").slice(0, 30),
    };
  });
  const primaryPhone = normalizeStudentPhone(input.mobile || input.phone || "");
  if (primaryPhone && !normalizedPhones.some((item) => item.number === primaryPhone)) {
    normalizedPhones.push({ number: primaryPhone, relation: "student" });
  }
  if (!normalizedPhones.length) throw new Error(`Student ${rollNo} needs at least one linked mobile number.`);
  const uniquePhones = [...new Map(normalizedPhones.map((item) => [`${item.number}:${item.relation}`, item])).values()];
  return {
    id: String(input.id || crypto.randomUUID()),
    collegeCode,
    college_code: collegeCode,
    rollNo,
    roll_no: rollNo,
    dob,
    name: String(input.name || "").trim().slice(0, 100),
    branch: String(input.branch || "").trim().slice(0, 100),
    currentYear: String(input.currentYear || input.current_year || "").slice(0, 30),
    phones: uniquePhones,
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function getJson(blobKey) {
  const store = await getDataStore(STORE, { consistency: "strong" });
  return store
    ? store.get(blobKey, { type: "json" })
    : readJson(getLocalDataDirectory("college-services", blobKey));
}

async function setJson(blobKey, value) {
  const store = await getDataStore(STORE, { consistency: "strong" });
  if (store) return store.setJSON(blobKey, value);
  const file = getLocalDataDirectory("college-services", blobKey);
  await fs.mkdir(path.dirname(file), { recursive: true });
  return fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function deleteJson(blobKey) {
  const store = await getDataStore(STORE, { consistency: "strong" });
  if (store) return store.delete(blobKey);
  try {
    await fs.unlink(getLocalDataDirectory("college-services", blobKey));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function listJson(prefix) {
  const store = await getDataStore(STORE, { consistency: "strong" });
  if (store) {
    const { blobs = [] } = await store.list({ prefix });
    const values = await Promise.all(blobs.map((blob) => store.get(blob.key, { type: "json" })));
    return values.filter(Boolean);
  }
  const directory = getLocalDataDirectory("college-services", prefix);
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const record = await readJson(path.join(directory, entry.name));
    if (record) records.push(record);
  }
  return records;
}

async function readSeedStudents() {
  const seed = await readJson(STUDENT_SEED);
  if (!Array.isArray(seed?.students)) throw new Error("students.json must contain a students array.");
  return seed.students;
}

export async function saveStudent(input) {
  const student = validateStudent(input);
  const studentKey = key("students", student.collegeCode, hash(student.rollNo));
  const existing = await getJson(studentKey);
  student.id = existing?.id || student.id;
  student.createdAt = existing?.createdAt || student.createdAt;
  await setJson(studentKey, student);
  return student;
}

export async function deleteStudent(collegeCode, rollNo) {
  const studentKey = key("students", String(collegeCode).toUpperCase(), hash(String(rollNo).trim().toUpperCase()));
  return deleteJson(studentKey);
}

export async function listStudents(collegeCode) {
  const normalizedCode = String(collegeCode).toUpperCase();
  const prefix = `students/${normalizedCode}/`;
  let students = await listJson(prefix);
  if (!students.length) {
    const seeded = (await readSeedStudents())
      .filter((student) => String(student.collegeCode || student.college_code || "").toUpperCase() === normalizedCode);
    for (const student of seeded) await saveStudent(student);
    students = seeded.length ? await listJson(prefix) : [];
  }
  return students.sort((a, b) => a.rollNo.localeCompare(b.rollNo));
}

export async function getStudentsByPhone(collegeCode, phone) {
  const normalizedPhone = normalizeStudentPhone(phone);
  if (!normalizedPhone) return [];
  return (await listStudents(collegeCode)).filter((student) =>
    student.phones.some((item) => item.number === normalizedPhone));
}

export async function getStudentById(collegeCode, id) {
  return (await listStudents(collegeCode)).find((student) => student.id === id) || null;
}

function privateKey(prefix, collegeCode, phone) {
  return key(prefix, collegeCode, hash(normalizeStudentPhone(phone)));
}

export async function getStudentAuth(collegeCode, phone) {
  return getJson(privateKey("auth", collegeCode, phone));
}

export async function saveStudentAuth(collegeCode, phone, auth) {
  return setJson(privateKey("auth", collegeCode, phone), auth);
}

export async function deleteStudentAuth(collegeCode, phone) {
  return deleteJson(privateKey("auth", collegeCode, phone));
}

export async function saveCertificateRequest(request) {
  const requestKey = key("requests", request.collegeCode, request.ticket);
  await setJson(requestKey, request);
  return request;
}

export async function getCertificateRequest(collegeCode, ticket) {
  return getJson(key("requests", collegeCode, ticket));
}

export async function listCertificateRequests(collegeCode) {
  return (await listJson(`requests/${String(collegeCode).toUpperCase()}/`))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function deleteCertificateRequest(collegeCode, ticket) {
  return deleteJson(key("requests", collegeCode, ticket));
}

export async function listScholarshipSchemes(collegeCode) {
  return (await listJson(`scholarships/${String(collegeCode).toUpperCase()}/`))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveScholarshipScheme(input) {
  const collegeCode = String(input.collegeCode || input.college_code || "").toUpperCase();
  const name = String(input.name || "").trim();
  const eligibility = String(input.eligibility || "").trim();
  const requiredDocuments = Array.isArray(input.requiredDocuments)
    ? [...new Set(input.requiredDocuments.map((item) => String(item).trim()).filter(Boolean))]
    : [];
  if (!/^[A-Z0-9]{2,12}$/u.test(collegeCode)) throw new Error("Scholarship college code is invalid.");
  if (name.length < 2 || name.length > 100) throw new Error("Scholarship name must be between 2 and 100 characters.");
  if (!eligibility || eligibility.length > 2000) throw new Error("Eligibility notes must be between 1 and 2000 characters.");
  if (requiredDocuments.length > 20 || requiredDocuments.some((item) => item.length > 120)) {
    throw new Error("Add at most 20 required documents, each up to 120 characters.");
  }
  const id = String(input.id || crypto.randomUUID());
  if (!/^[A-Za-z0-9_-]{1,80}$/u.test(id)) throw new Error("Scholarship ID is invalid.");
  const scheme = {
    id,
    collegeCode,
    college_code: collegeCode,
    name,
    eligibility,
    requiredDocuments,
    enabled: input.enabled !== false,
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await setJson(key("scholarships", collegeCode, id), scheme);
  return scheme;
}

export async function deleteScholarshipScheme(collegeCode, id) {
  return deleteJson(key("scholarships", String(collegeCode).toUpperCase(), id));
}

export async function listPlacementNotices(collegeCode) {
  return (await listJson(`placements/${String(collegeCode).toUpperCase()}/`))
    .sort((a, b) => String(a.deadline || "9999-12-31").localeCompare(String(b.deadline || "9999-12-31")) ||
      a.company.localeCompare(b.company));
}

export async function savePlacementNotice(input) {
  const collegeCode = String(input.collegeCode || input.college_code || "").toUpperCase();
  const company = String(input.company || "").trim();
  const role = String(input.role || "").trim();
  const eligibility = String(input.eligibility || "").trim();
  const deadline = String(input.deadline || "").trim();
  const applicationUrl = String(input.applicationUrl || "").trim();
  if (!/^[A-Z0-9]{2,12}$/u.test(collegeCode)) throw new Error("Placement college code is invalid.");
  if (company.length < 2 || company.length > 100) throw new Error("Company name must be between 2 and 100 characters.");
  if (role.length < 2 || role.length > 100) throw new Error("Role must be between 2 and 100 characters.");
  if (!eligibility || eligibility.length > 2000) throw new Error("Eligibility notes must be between 1 and 2000 characters.");
  if (deadline && (!/^\d{4}-\d{2}-\d{2}$/u.test(deadline) ||
    Number.isNaN(new Date(`${deadline}T00:00:00.000Z`).getTime()) ||
    new Date(`${deadline}T00:00:00.000Z`).toISOString().slice(0, 10) !== deadline)) {
    throw new Error("Deadline must be a valid YYYY-MM-DD date.");
  }
  if (applicationUrl && (applicationUrl.length > 500 || !/^https:\/\/\S+$/iu.test(applicationUrl))) {
    throw new Error("Application link must be a valid HTTPS URL.");
  }
  const id = String(input.id || crypto.randomUUID());
  if (!/^[A-Za-z0-9_-]{1,80}$/u.test(id)) throw new Error("Placement notice ID is invalid.");
  const notice = {
    id,
    collegeCode,
    college_code: collegeCode,
    company,
    role,
    eligibility,
    deadline,
    applicationUrl,
    enabled: input.enabled !== false,
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await setJson(key("placements", collegeCode, id), notice);
  return notice;
}

export async function deletePlacementNotice(collegeCode, id) {
  return deleteJson(key("placements", String(collegeCode).toUpperCase(), id));
}
