const BACKGROUND_PATH = "/.netlify/functions/rag-index-background";

export async function triggerDriveIndexSync(origin, collegeCode, folderId) {
  const token = process.env.RAG_INDEX_TOKEN;
  if (!process.env.RAG_INDEX_URL || !token) {
    throw new Error("RAG_INDEX_URL and RAG_INDEX_TOKEN must be configured before starting an index sync.");
  }
  const response = await fetch(new URL(BACKGROUND_PATH, origin), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ collegeCode, folderId }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 202) {
    throw new Error(`Could not queue the Google Drive index sync (HTTP ${response.status}).`);
  }
}
