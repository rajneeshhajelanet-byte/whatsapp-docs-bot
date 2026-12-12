import fs from "node:fs/promises";
import path from "node:path";
import {
  getDataStore,
  getLocalDataDirectory,
} from "./data.mjs";

const STORE_NAME = "whatsapp-docs-website-imports";

function jobKey(id) {
  return `jobs/${id}.json`;
}

function documentKey(collegeCode, id) {
  return `documents/${collegeCode}/${id}.json`;
}

function originalKey(collegeCode, id, filename) {
  return `originals/${collegeCode}/${id}/${filename}`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function removeFile(file) {
  try {
    await fs.unlink(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function saveImportJob(job) {
  const store = await getDataStore(STORE_NAME);
  if (store) {
    await store.setJSON(jobKey(job.id), job);
    return;
  }
  await writeJson(getLocalDataDirectory("website-imports", jobKey(job.id)), job);
}

export async function getImportJob(id) {
  const store = await getDataStore(STORE_NAME);
  if (store) return store.get(jobKey(id), { type: "json" });
  return readJson(getLocalDataDirectory("website-imports", jobKey(id)));
}

export async function listImportJobs(collegeCode) {
  const prefix = "jobs/";
  const store = await getDataStore(STORE_NAME);
  if (store) {
    const { blobs = [] } = await store.list({ prefix });
    const jobs = await Promise.all(blobs.map((blob) => store.get(blob.key, { type: "json" })));
    return jobs
      .filter((job) => job && (!collegeCode || job.collegeCode === collegeCode))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  const directory = getLocalDataDirectory("website-imports", prefix);
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const jobs = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const job = await readJson(path.join(directory, entry.name));
    if (job && (!collegeCode || job.collegeCode === collegeCode)) jobs.push(job);
  }
  return jobs.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteImportJob(id) {
  const store = await getDataStore(STORE_NAME);
  if (store) {
    await store.delete(jobKey(id));
    return;
  }
  await removeFile(getLocalDataDirectory("website-imports", jobKey(id)));
}

export async function saveImportedDocument(document, original) {
  const store = await getDataStore(STORE_NAME);
  const key = documentKey(document.collegeCode, document.id);
  if (store) {
    await store.setJSON(key, document);
    if (original) {
      await store.set(
        originalKey(document.collegeCode, document.id, document.originalFilename),
        original,
        { metadata: { contentType: document.originalMimeType || "application/octet-stream" } },
      );
    }
    return;
  }

  const localDocumentKey = path.join("documents", document.collegeCode, `${document.id}.json`);
  await writeJson(getLocalDataDirectory("website-imports", localDocumentKey), document);
  if (original) {
    const file = getLocalDataDirectory(
      "website-imports",
      "originals",
      document.collegeCode,
      document.id,
      document.originalFilename,
    );
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, original);
  }
}

export async function getImportedDocument(collegeCode, id) {
  const store = await getDataStore(STORE_NAME);
  const key = documentKey(collegeCode, id);
  if (store) return store.get(key, { type: "json" });
  return readJson(getLocalDataDirectory("website-imports", key));
}

export async function listImportedDocuments(collegeCode) {
  const prefix = `documents/${collegeCode}/`;
  const store = await getDataStore(STORE_NAME);
  if (store) {
    const { blobs = [] } = await store.list({ prefix });
    const documents = await Promise.all(blobs.map((blob) => store.get(blob.key, { type: "json" })));
    return documents.filter(Boolean).sort((a, b) => b.uploadedAt - a.uploadedAt);
  }

  const directory = getLocalDataDirectory("website-imports", prefix);
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const documents = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const document = await readJson(path.join(directory, entry.name));
    if (document) documents.push(document);
  }
  return documents.sort((a, b) => b.uploadedAt - a.uploadedAt);
}

export async function getImportedOriginal(collegeCode, id, filename) {
  const store = await getDataStore(STORE_NAME);
  const key = originalKey(collegeCode, id, filename);
  if (store) {
    const result = await store.get(key, { type: "arrayBuffer" });
    return result ? Buffer.from(result) : null;
  }
  try {
    return await fs.readFile(getLocalDataDirectory("website-imports", key));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function deleteImportedDocument(collegeCode, id) {
  const document = await getImportedDocument(collegeCode, id);
  if (!document) return false;
  const store = await getDataStore(STORE_NAME);
  if (store) {
    await store.delete(documentKey(collegeCode, id));
    if (document.originalFilename) {
      await store.delete(originalKey(collegeCode, id, document.originalFilename));
    }
  } else {
    await removeFile(getLocalDataDirectory("website-imports", documentKey(collegeCode, id)));
    if (document.originalFilename) {
      await removeFile(getLocalDataDirectory(
        "website-imports",
        originalKey(collegeCode, id, document.originalFilename),
      ));
    }
  }
  return true;
}

export async function getPublishedWebsiteDocuments(collegeCode, knowledgeSource) {
  const documents = await listImportedDocuments(collegeCode);
  const now = Date.now();
  return documents
    .filter((document) =>
      document.status === "approved" &&
      document.knowledgeSource === knowledgeSource &&
      !document.supersededBy &&
      !document.removedAt &&
      !document.removedFromSourceAt &&
      (!document.expiresAt || document.expiresAt > now),
    )
    .map((document) => ({
      name: document.filename,
      content: document.markdown,
      sourceUrl: document.sourceUrl,
    }));
}
