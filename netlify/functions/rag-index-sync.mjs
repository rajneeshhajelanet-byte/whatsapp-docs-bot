import { getInstituteRegistry } from "./lib/data.mjs";
import { triggerDriveIndexSync } from "./lib/rag-index-jobs.mjs";

export default async (request) => {
  const hasIndexUrl = Boolean(process.env.RAG_INDEX_URL);
  const hasIndexToken = Boolean(process.env.RAG_INDEX_TOKEN);
  if (!hasIndexUrl || !hasIndexToken) {
    if (hasIndexUrl || hasIndexToken) {
      console.error("Scheduled D1 index sync is disabled because only one of RAG_INDEX_URL and RAG_INDEX_TOKEN is configured.");
    }
    return Response.json({ queued: 0, skipped: "D1 index is not configured." });
  }
  const registry = await getInstituteRegistry();
  const sources = Object.entries(registry.googleDriveSources)
    .filter(([, source]) => source.permissionConfirmed === true && source.folderId);
  const queued = [];
  const failures = [];

  for (const [collegeCode, source] of sources) {
    try {
      await triggerDriveIndexSync(new URL(request.url).origin, collegeCode, source.folderId);
      queued.push(collegeCode);
    } catch (error) {
      console.error("Could not queue scheduled Google Drive index sync", collegeCode, error.message);
      failures.push(collegeCode);
    }
  }
  if (failures.length) {
    return Response.json({ queued: queued.length, failed: failures }, { status: 500 });
  }
  return Response.json({ queued: queued.length });
};

export const config = { schedule: "0 5 * * *" };
