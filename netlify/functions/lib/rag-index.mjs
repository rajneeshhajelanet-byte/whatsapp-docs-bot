import { syncGoogleDriveSource } from "./google-drive.mjs";

const MAX_INDEX_CHUNKS = 1000;
const CHUNK_CHARS = 1800;
const CHUNK_OVERLAP = 200;

function indexEndpoint(path) {
  const configured = process.env.RAG_INDEX_URL;
  const token = process.env.RAG_INDEX_TOKEN;
  if (!configured || !token) {
    throw new Error("RAG_INDEX_URL and RAG_INDEX_TOKEN must be configured to use the D1 text index.");
  }
  let base;
  try {
    base = new URL(configured);
  } catch {
    throw new Error("RAG_INDEX_URL must be a valid HTTPS URL.");
  }
  if (base.protocol !== "https:") throw new Error("RAG_INDEX_URL must use HTTPS.");
  base.pathname = `${base.pathname.replace(/\/+$/u, "")}${path}`;
  base.search = "";
  base.hash = "";
  return { url: base.href, token };
}

function chunksFromDocuments(documents) {
  const chunks = [];
  for (const document of documents) {
    const text = document.content.replace(/\s+/gu, " ").trim();
    if (!text) continue;
    let start = 0;
    while (start < text.length) {
      const end = Math.min(start + CHUNK_CHARS, text.length);
      const part = text.slice(start, end).trim();
      if (part) {
        chunks.push({
          fileId: document.fileId,
          name: document.name,
          sourceUrl: document.sourceUrl,
          modifiedTime: document.modifiedTime || "",
          text: part,
        });
      }
      if (end === text.length) break;
      start = end - CHUNK_OVERLAP;
    }
  }
  if (chunks.length > MAX_INDEX_CHUNKS) {
    throw new Error(`Drive source contains more than ${MAX_INDEX_CHUNKS} searchable chunks. Split the source into smaller institute folders.`);
  }
  return chunks;
}

async function requestIndex(path, payload, fetchImpl) {
  const { url, token } = indexEndpoint(path);
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`D1 text index returned an invalid response (${response.status}).`);
  }
  if (!response.ok) {
    throw new Error(typeof data.error === "string"
      ? `D1 text index error: ${data.error}`
      : `D1 text index request failed (${response.status}).`);
  }
  return data;
}

export async function syncDriveFolderToRag(collegeCode, source, {
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!source?.folderId || source.permissionConfirmed !== true) {
    throw new Error("A permission-confirmed Google Drive folder is required to sync the search index.");
  }
  const { documents, errors, personalDataSkipped } = await syncGoogleDriveSource(source, { fetchImpl });
  if (errors.length) {
    console.error("Google Drive index sync is incomplete; keeping the previous index", errors);
    throw new Error(`Could not read ${errors.length} Drive file(s); the existing index was not changed.`);
  }
  const chunks = chunksFromDocuments(documents);
  const result = await requestIndex("/sync", {
    collegeCode: String(collegeCode).toUpperCase(),
    folderId: source.folderId,
    chunks,
  }, fetchImpl);
  return {
    ...result,
    filesRead: documents.length,
    personalDataSkipped,
  };
}

export async function searchDriveRagIndex(collegeCode, source, question, {
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!source?.folderId || source.permissionConfirmed !== true) return [];
  const result = await requestIndex("/search", {
    collegeCode: String(collegeCode).toUpperCase(),
    folderId: source.folderId,
    question,
  }, fetchImpl);
  return Array.isArray(result.results) ? result.results : [];
}

export async function clearDriveRagIndex(collegeCode, folderId, {
  fetchImpl = globalThis.fetch,
} = {}) {
  return requestIndex("/clear", {
    collegeCode: String(collegeCode).toUpperCase(),
    folderId,
  }, fetchImpl);
}
