import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getDataStore, getLocalDataDirectory } from "./data.mjs";

const STORE = "whatsapp-docs-admission";

function phoneKey(phone) {
  return crypto.createHash("sha256").update(String(phone)).digest("hex");
}

function leadKey(collegeCode, phone) {
  return `leads/${collegeCode}/${phoneKey(phone)}.json`;
}

function stateKey(collegeCode, phone) {
  return `states/${collegeCode}/${phoneKey(phone)}.json`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function setJson(key, value) {
  const store = await getDataStore(STORE, { consistency: "strong" });
  if (store) return store.setJSON(key, value);
  const file = getLocalDataDirectory("admission", key);
  await fs.mkdir(path.dirname(file), { recursive: true });
  return fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function getJson(key) {
  const store = await getDataStore(STORE, { consistency: "strong" });
  return store ? store.get(key, { type: "json" }) : readJson(getLocalDataDirectory("admission", key));
}

async function deleteKey(key) {
  const store = await getDataStore(STORE, { consistency: "strong" });
  if (store) return store.delete(key);
  try {
    await fs.unlink(getLocalDataDirectory("admission", key));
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
  const directory = getLocalDataDirectory("admission", prefix);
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

export async function getAdmissionLead(collegeCode, phone) {
  return getJson(leadKey(collegeCode, phone));
}

export async function saveAdmissionLead(lead) {
  const existing = await getAdmissionLead(lead.collegeCode, lead.phone);
  const now = new Date().toISOString();
  const details = lead.details || {
    name: lead.name ?? existing?.details?.name ?? "",
    branch: lead.branch ?? existing?.details?.branch ?? "",
    currentStatus: lead.currentStatus ?? existing?.details?.currentStatus ?? "",
    entranceExam: lead.entranceExam ?? existing?.details?.entranceExam ?? "",
    score: lead.score ?? existing?.details?.score ?? "",
    city: lead.city ?? existing?.details?.city ?? "",
  };
  const saved = {
    ...existing,
    ...lead,
    id: existing?.id || lead.id || crypto.randomUUID(),
    collegeCode: lead.collegeCode,
    college_code: lead.collegeCode,
    details,
    first_question: lead.firstQuestion ?? existing?.first_question ?? "",
    assigned_to: lead.assignedTo ?? existing?.assigned_to ?? "",
    status: lead.status || existing?.status || "New",
    createdAt: existing?.createdAt || lead.createdAt || now,
    created_at: existing?.createdAt || lead.createdAt || now,
    updatedAt: now,
    updated_at: now,
  };
  await setJson(leadKey(saved.collegeCode, saved.phone), saved);
  return saved;
}

export async function listAdmissionLeads(collegeCode) {
  return (await listJson(`leads/${collegeCode}/`))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function deleteAdmissionLead(collegeCode, phone) {
  return deleteKey(leadKey(collegeCode, phone));
}

export async function getLeadConversation(collegeCode, phone) {
  return getJson(stateKey(collegeCode, phone));
}

export async function saveLeadConversation(collegeCode, phone, state) {
  return setJson(stateKey(collegeCode, phone), {
    ...state,
    collegeCode,
    updatedAt: new Date().toISOString(),
  });
}

export async function deleteLeadConversation(collegeCode, phone) {
  return deleteKey(stateKey(collegeCode, phone));
}

export async function saveQuestionEvent(event) {
  const id = crypto.randomUUID();
  await setJson(`questions/${event.collegeCode}/${id}.json`, { ...event, id });
  return id;
}

export async function listQuestionEvents(collegeCode) {
  return (await listJson(`questions/${collegeCode}/`))
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
}

export async function deleteQuestionEvent(collegeCode, id) {
  return deleteKey(`questions/${collegeCode}/${id}.json`);
}
