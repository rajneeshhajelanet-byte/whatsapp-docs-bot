import { getInstituteRegistry } from "./lib/data.mjs";
import { createWebsiteImportJob } from "./lib/website-crawler.mjs";
import { triggerSiteImport } from "./lib/site-import-jobs.mjs";

export default async (request) => {
  const registry = await getInstituteRegistry();
  const sources = Object.entries(registry.websiteSources)
    .filter(([, source]) => source.weekly && source.permissionConfirmed);
  const started = [];
  for (const [collegeCode, source] of sources) {
    const job = await createWebsiteImportJob({
      collegeCode,
      sourceUrl: source.url,
      maxPages: source.maxPages,
      includeFiles: source.includeFiles,
      requestedBy: "weekly-schedule",
      resync: true,
    });
    await triggerSiteImport(new URL(request.url).origin, job);
    started.push(job.id);
  }
  return Response.json({ started: started.length });
};

export const config = { schedule: "0 3 * * 1" };
