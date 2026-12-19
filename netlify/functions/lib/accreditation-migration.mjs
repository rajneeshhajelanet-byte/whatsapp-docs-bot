// One-time copy of accreditation records + evidence from Netlify Blobs into the accreditation
// Worker (D1 + each college's storage). Safe to re-run: files already copied with the same SHA-256
// are skipped. Only a run with zero failures marks the migration "completed"; from then on records
// and evidence are read from the Worker and Blobs is no longer read for them (nothing is deleted).

import crypto from "node:crypto";
import { getInstituteRegistry } from "./data.mjs";
import { accreditationRemoteConfigured, remoteCall, remoteUpload } from "./accreditation-remote.mjs";
import { getMigrationState, legacyStore, recordTitle, setMigrationState } from "./accreditation-store.mjs";

const BACKGROUND_PATH = "/.netlify/functions/accreditation-migrate-background";
const STALE_MS = 20 * 60 * 1000;
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

export async function startMigration(origin, actor) {
  if (!accreditationRemoteConfigured()) throw new Error("Set ACCREDITATION_URL and ACCREDITATION_TOKEN in Netlify first.");
  const state = await getMigrationState();
  if (state.status === "running" && Date.now() - Date.parse(state.updatedAt || 0) < STALE_MS) {
    throw new Error("The migration is already running.");
  }
  const token = crypto.randomBytes(32).toString("base64url");
  await setMigrationState({ ...state, status: "running", tokenHash: sha256(token), startedBy: actor, startedAt: new Date().toISOString() });
  const response = await fetch(new URL(BACKGROUND_PATH, origin), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok && response.status !== 202) {
    await setMigrationState({ ...state, status: "failed", error: `Background job could not start (HTTP ${response.status}).` });
    throw new Error("Could not start the migration job.");
  }
  return { started: true };
}

export async function authorizeMigration(token) {
  const state = await getMigrationState();
  if (typeof token !== "string" || !state.tokenHash) return false;
  const expected = Buffer.from(state.tokenHash, "hex");
  const actual = Buffer.from(sha256(token), "hex");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false;
  await setMigrationState({ ...state, tokenHash: null });
  return true;
}

export async function runMigration() {
  const registry = await getInstituteRegistry();
  const codes = await legacyStore.listCollegeCodes(registry.colleges.map((college) => college.code));
  const report = { colleges: {}, totals: { records: 0, recordsFailed: 0, files: 0, filesSkipped: 0, filesFailed: 0, filesMissing: 0 }, problems: [] };
  const problem = (code, text) => {
    if (report.problems.length < 200) report.problems.push(`${code}: ${text}`);
  };

  for (const code of codes) {
    if (!/^[A-Z0-9]{2,12}$/.test(code)) continue;
    const college = { records: 0, recordsVerified: 0, files: 0, filesSkipped: 0, filesFailed: 0, filesMissing: 0 };
    report.colleges[code] = college;
    const records = await legacyStore.listRecords(code);
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const record of records) {
      try {
        await remoteCall("records/put", { method: "POST", body: { collegeId: code, record } });
        college.records += 1;
      } catch (error) {
        problem(code, `record ${record.id}: ${error.message}`);
      }
    }
    // Verify: every legacy record id must now be readable from the Worker for this college.
    const remoteIds = new Set((await remoteCall("records", { query: { collegeId: code } })).records.map((r) => r.id));
    college.recordsVerified = records.filter((record) => remoteIds.has(record.id)).length;
    const missing = records.length - college.recordsVerified;
    if (missing) {
      report.totals.recordsFailed += missing;
      problem(code, `${missing} record(s) are not readable from the new storage after copying`);
    }
    report.totals.records += college.recordsVerified;

    for (const evidence of await legacyStore.listEvidence(code)) {
      const bytes = await legacyStore.getEvidenceFile(code, evidence.id);
      if (!bytes) {
        college.filesMissing += 1;
        problem(code, `evidence ${evidence.id} (${evidence.originalFilename}) has no file in Blobs; nothing to copy`);
        continue;
      }
      const hash = sha256(bytes);
      const existing = (await remoteCall("files/one", { query: { collegeId: code, id: evidence.id } })).file;
      if (existing?.uploadStatus === "uploaded" && existing.sha256 === hash) {
        college.filesSkipped += 1;
        continue;
      }
      const record = byId.get(evidence.recordId);
      const result = await remoteUpload({
        collegeId: code,
        id: evidence.id,
        name: evidence.originalFilename,
        mimeType: evidence.mimeType,
        academicYear: record?.academicYear || evidence.academicYear,
        entityType: record?.entityType || "unlinked",
        recordTitle: record ? recordTitle(record) : "unlinked",
        recordId: evidence.recordId,
        doc: { ...evidence, sha256: hash, migratedFrom: "netlify_blobs" },
      }, bytes);
      if (result.ok && result.file.sha256 === hash) college.files += 1;
      else {
        college.filesFailed += 1;
        problem(code, `evidence ${evidence.id}: ${result.ok ? "checksum mismatch after upload" : result.error}`);
      }
    }
    for (const key of ["files", "filesSkipped", "filesFailed", "filesMissing"]) report.totals[key] += college[key];
  }

  const failed = report.totals.recordsFailed + report.totals.filesFailed;
  await setMigrationState({
    status: failed ? "failed" : "completed",
    finishedAt: new Date().toISOString(),
    report,
    error: failed ? `${failed} item(s) could not be copied. Fix the problems and run the migration again.` : null,
  });
  return report;
}
