import crypto from "node:crypto";
import { getImportJob, saveImportJob } from "./website-import-store.mjs";

const BACKGROUND_PATH = "/.netlify/functions/site-import-background";

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function triggerSiteImport(origin, job) {
  const token = crypto.randomBytes(32).toString("base64url");
  job.triggerTokenHash = hashToken(token);
  job.status = "queued";
  job.updatedAt = Date.now();
  await saveImportJob(job);

  const response = await fetch(new URL(BACKGROUND_PATH, origin), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId: job.id, token }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok && response.status !== 202) {
    job.status = "paused";
    job.errors.push({ message: `Background worker could not be started (HTTP ${response.status}).` });
    job.updatedAt = Date.now();
    delete job.triggerTokenHash;
    await saveImportJob(job);
    throw new Error("Could not start the website import background worker.");
  }
}

export async function authorizeImportWorker(jobId, token) {
  if (typeof token !== "string" || !token) return null;
  const job = await getImportJob(jobId);
  if (!job?.triggerTokenHash) return null;
  const expected = Buffer.from(job.triggerTokenHash, "hex");
  const actual = Buffer.from(hashToken(token), "hex");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  delete job.triggerTokenHash;
  job.status = "queued";
  job.updatedAt = Date.now();
  await saveImportJob(job);
  return job;
}

