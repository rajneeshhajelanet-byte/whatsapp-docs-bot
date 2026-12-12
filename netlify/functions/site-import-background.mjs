import {
  getImportJob,
  saveImportJob,
} from "./lib/website-import-store.mjs";
import {
  crawlWebsiteBatch,
} from "./lib/website-crawler.mjs";
import {
  authorizeImportWorker,
  triggerSiteImport,
} from "./lib/site-import-jobs.mjs";

export default async (request) => {
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const job = await authorizeImportWorker(body?.jobId, body?.token);
  if (!job) return new Response("Unauthorized", { status: 401 });

  try {
    job.status = "queued";
    await saveImportJob(job);
    const result = await crawlWebsiteBatch(job.id);
    if (result.status === "queued") {
      await triggerSiteImport(new URL(request.url).origin, result);
    }
  } catch (error) {
    const current = await getImportJob(job.id);
    if (current) {
      current.status = "paused";
      current.updatedAt = Date.now();
      current.errors ||= [];
      current.errors.push({ message: error.message || "Import stopped unexpectedly." });
      delete current.triggerTokenHash;
      await saveImportJob(current);
    }
    console.error("Website import stopped", job.id, error.message);
  }

  return new Response(null, { status: 202 });
};

export const config = { background: true };
