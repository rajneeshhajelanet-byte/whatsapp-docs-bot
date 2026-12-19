// Staff members = the WhatsApp access list for accreditation. An ACTIVE member with role "staff"
// may send photos/PDFs/voice notes to create records; "naac_coordinator" also gets the daily
// summary and may approve. Every other number is Q&A only. Roles change only from the admin
// "Staff members" screen, never from anything typed on WhatsApp.

import crypto from "node:crypto";
import { accreditationRemoteConfigured, remoteCall } from "./accreditation-remote.mjs";
import { getWhatsAppState, legacyStaffStore, listAuditUsers, setWhatsAppState } from "./accreditation-store.mjs";

export const STAFF_ROLES = ["staff", "naac_coordinator"];
export const NOT_STAFF_FILE_REPLY = "I can answer questions, but I can't accept files.";

/** 9876543210 / 09876543210 / 919876543210 / +91 98765-43210 -> +919876543210, else "". */
export function normalizeIndianPhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : "";
}

const useWorker = () => accreditationRemoteConfigured();
let importChecked = false;

/**
 * One-time move of the old staff phone mappings (accreditation users with role "staff" and a
 * WhatsApp number) into staff_members. Idempotent; numbers already in the list are left alone.
 */
export async function ensureLegacyStaffImported() {
  if (importChecked) return;
  const state = await getWhatsAppState("import", "staff-members").catch(() => null);
  if (state?.done) {
    importChecked = true;
    return;
  }
  const users = (await listAuditUsers()).filter((user) => user.role === "staff" && user.phone && user.enabled !== false);
  const skipped = [];
  for (const user of users) {
    const phone = normalizeIndianPhone(user.phone);
    if (!phone || !/^[A-Z0-9]{2,12}$/.test(user.collegeCode || "")) {
      skipped.push(user.username);
      continue;
    }
    const existing = (await listStaffMembers(user.collegeCode, { skipImport: true })).find((m) => m.phone === phone);
    if (existing) continue;
    await writeMember(user.collegeCode, {
      id: crypto.randomUUID(), name: user.username, phone, role: "staff", active: true,
      addedBy: "import-from-staff-accounts", addedAt: new Date().toISOString(),
    });
  }
  if (skipped.length) console.warn("Staff import skipped (not a +91 number or no college):", skipped.join(", "));
  await setWhatsAppState("import", "staff-members", { done: true, at: new Date().toISOString(), imported: users.length - skipped.length, skipped });
  importChecked = true;
}

async function writeMember(instituteId, member) {
  if (useWorker()) return (await remoteCall("staff/put", { method: "POST", body: { collegeId: instituteId, member } })).member;
  const all = await legacyStaffStore.list();
  if (all.some((m) => m.instituteId === instituteId && m.phone === member.phone && m.id !== member.id)) {
    throw new Error("This WhatsApp number is already in the staff list.");
  }
  const saved = { ...member, instituteId, active: member.active !== false };
  await legacyStaffStore.save(saved);
  return saved;
}

export async function listStaffMembers(instituteId, { skipImport = false } = {}) {
  if (!skipImport) await ensureLegacyStaffImported();
  if (useWorker()) return (await remoteCall("staff", { query: { collegeId: instituteId } })).members;
  return (await legacyStaffStore.list()).filter((m) => m.instituteId === instituteId)
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
}

/** Add or edit a member. Returns { member, created }. */
export async function saveStaffMember(instituteId, input, actor) {
  const phone = normalizeIndianPhone(input.phone);
  if (!phone) throw new Error("Enter a 10-digit Indian WhatsApp number (it is saved as +91XXXXXXXXXX).");
  const name = String(input.name || "").replace(/\s+/g, " ").trim().slice(0, 100);
  if (!name) throw new Error("Enter the staff member's name.");
  if (!STAFF_ROLES.includes(input.role)) throw new Error("Choose Staff or NAAC coordinator.");
  const existing = input.id ? (await listStaffMembers(instituteId)).find((m) => m.id === input.id) : null;
  if (input.id && !existing) throw new Error("Staff member not found.");
  const member = await writeMember(instituteId, {
    id: existing?.id || crypto.randomUUID(),
    name,
    phone,
    role: input.role,
    active: input.active === undefined ? (existing ? existing.active : true) : input.active !== false,
    addedBy: existing?.addedBy || actor,
    addedAt: existing?.addedAt || new Date().toISOString(),
  });
  return { member, created: !existing, previous: existing };
}

export async function setStaffActive(instituteId, id, active, actor) {
  const existing = (await listStaffMembers(instituteId)).find((m) => m.id === id);
  if (!existing) throw new Error("Staff member not found.");
  return (await saveStaffMember(instituteId, { ...existing, active }, actor)).member;
}

export async function removeStaffMember(instituteId, id) {
  const existing = (await listStaffMembers(instituteId)).find((m) => m.id === id);
  if (!existing) return null;
  if (useWorker()) await remoteCall("staff/delete", { method: "POST", body: { collegeId: instituteId, id } });
  else await legacyStaffStore.remove(id);
  return existing;
}

/** Active memberships of a number, read fresh on every message (deactivation is immediate). */
export async function activeMembershipsFor(phone) {
  const normalized = normalizeIndianPhone(phone);
  if (!normalized) return [];
  await ensureLegacyStaffImported();
  if (useWorker()) return (await remoteCall("staff/by-phone", { query: { phone: normalized } })).members;
  return (await legacyStaffStore.list()).filter((m) => m.phone === normalized && m.active !== false);
}

/**
 * Who is this WhatsApp sender for accreditation? `sender` must be the `from` of the WhatsApp
 * payload. The institute is the business number's college, else the sender's mapped college,
 * else their only membership. Returns the member or null (= Q&A only).
 */
export async function resolveStaffSender(sender, { businessCollege = null, mappedCollege = null } = {}) {
  const memberships = await activeMembershipsFor(sender);
  if (!memberships.length) return null;
  for (const code of [businessCollege, mappedCollege]) {
    const match = code && memberships.find((m) => m.instituteId === code);
    if (match) return match;
  }
  if (businessCollege) return null; // staff of another college writing to this college's number
  return memberships.length === 1 ? memberships[0] : null;
}

/** The shape the accreditation WhatsApp flow works with. */
export function flowUserFor(member) {
  return {
    staffId: member.id,
    role: member.role === "naac_coordinator" ? "iqac_coordinator" : "staff",
    username: member.name,
    name: member.name,
    phone: member.phone,
    collegeCode: member.instituteId,
  };
}

export async function listActiveCoordinators(instituteCodes) {
  const out = [];
  for (const code of instituteCodes) {
    out.push(...(await listStaffMembers(code)).filter((m) => m.active && m.role === "naac_coordinator"));
  }
  return out;
}
