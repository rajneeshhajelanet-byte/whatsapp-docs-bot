import { getInstituteRegistry } from "./lib/data.mjs";
import { syncDriveFolderToRag } from "./lib/rag-index.mjs";

export default async (request) => {
  const expected = process.env.RAG_INDEX_TOKEN;
  if (!expected || request.headers.get("authorization") !== `Bearer ${expected}`) {
    return new Response("Unauthorized", { status: 401 });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response("Send valid JSON", { status: 400 });
  }
  const collegeCode = typeof body?.collegeCode === "string" ? body.collegeCode.toUpperCase() : "";
  const folderId = typeof body?.folderId === "string" ? body.folderId : "";
  const registry = await getInstituteRegistry();
  const source = registry.googleDriveSources[collegeCode];
  if (!source?.folderId || source.folderId !== folderId || source.permissionConfirmed !== true) {
    return new Response("The authorized Drive source has changed or is unavailable.", { status: 409 });
  }
  try {
    const result = await syncDriveFolderToRag(collegeCode, source);
    console.info("Google Drive search index sync completed", collegeCode, {
      filesRead: result.filesRead,
      chunksIndexed: result.chunksIndexed,
      personalDataSkipped: result.personalDataSkipped,
    });
    return Response.json({ ok: true });
  } catch (error) {
    console.error("Google Drive search index sync failed", collegeCode, error.message);
    return Response.json({ error: "Google Drive search index sync failed." }, { status: 500 });
  }
};

export const config = { background: true };
