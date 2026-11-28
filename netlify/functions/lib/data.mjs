import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export const INSTITUTE_CODE_PATTERN = /^[A-Z0-9]{2,12}$/;

const ROOT = process.cwd();
const LOCAL_DATA_DIR = path.join(ROOT, ".local-data");
const INSTITUTES_FILE = path.join(ROOT, "institutes.json");

// CONTEXT is only set during builds, not when deployed functions run, so detect
// the Netlify runtime directly. Outside Netlify (tests, plain node) use local files.
function isRunningOnNetlify() {
  return Boolean(globalThis.Netlify || process.env.NETLIFY_BLOBS_CONTEXT || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

function isLocalDevelopment() {
  return process.env.NETLIFY_DEV === "true" || process.env.CONTEXT === "dev" || !isRunningOnNetlify();
}

async function getBlobStore(name) {
  if (isLocalDevelopment()) return null;
  const { getStore } = await import("@netlify/blobs");
  return getStore(name);
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJsonFile(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function senderKey(sender) {
  return crypto.createHash("sha256").update(sender).digest("hex");
}

export async function getInstitutes() {
  const store = await getBlobStore("whatsapp-docs-institutes");
  if (store) {
    const saved = await store.get("index", { type: "json" });
    if (saved) return saved;
  }
  return readJsonFile(INSTITUTES_FILE, {});
}

export async function saveInstitutes(institutes) {
  const store = await getBlobStore("whatsapp-docs-institutes");
  if (store) {
    await store.setJSON("index", institutes);
    return;
  }
  await writeJsonFile(INSTITUTES_FILE, institutes);
}

async function collectLocalDocs(dir, base = dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const docs = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      docs.push(...(await collectLocalDocs(fullPath, base)));
    } else if (/\.(md|txt)$/i.test(entry.name)) {
      docs.push({
        name: path.relative(base, fullPath).replaceAll(path.sep, "/"),
        content: await fs.readFile(fullPath, "utf8"),
      });
    }
  }
  return docs;
}

export async function listInstituteDocs(code) {
  const localDocs = await collectLocalDocs(path.join(ROOT, "docs", code));
  const byName = new Map(localDocs.map((doc) => [doc.name, doc]));
  const store = await getBlobStore("whatsapp-docs-files");
  if (store) {
    const { blobs = [] } = await store.list({ prefix: `${code}/` });
    for (const blob of blobs) {
      const name = blob.key.slice(code.length + 1);
      if (!/\.(md|txt)$/i.test(name)) continue;
      const content = await store.get(blob.key, { type: "text" });
      if (content !== null) byName.set(name, { name, content });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveInstituteDoc(code, name, content) {
  const key = `${code}/${name}`;
  const store = await getBlobStore("whatsapp-docs-files");
  if (store) {
    await store.set(key, content, { metadata: { contentType: "text/plain; charset=utf-8" } });
    return;
  }
  const destination = path.join(ROOT, "docs", code, name);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, content, "utf8");
}

async function getRecord(storeName, key, localFile) {
  const store = await getBlobStore(storeName);
  if (store) return store.get(key, { type: "json" });
  return readJsonFile(localFile, null);
}

async function setRecord(storeName, key, localFile, value) {
  const store = await getBlobStore(storeName);
  if (store) {
    await store.setJSON(key, value);
    return;
  }
  await writeJsonFile(localFile, value);
}

async function deleteRecord(storeName, key, localFile) {
  const store = await getBlobStore(storeName);
  if (store) {
    await store.delete(key);
    return;
  }
  try {
    await fs.unlink(localFile);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export function validInstituteCode(code) {
  return typeof code === "string" && INSTITUTE_CODE_PATTERN.test(code);
}

export async function getSenderInstitute(sender) {
  const key = senderKey(sender);
  return getRecord(
    "whatsapp-docs-senders",
    key,
    path.join(LOCAL_DATA_DIR, "senders", `${key}.json`),
  );
}

export async function setSenderInstitute(sender, code) {
  const key = senderKey(sender);
  return setRecord(
    "whatsapp-docs-senders",
    key,
    path.join(LOCAL_DATA_DIR, "senders", `${key}.json`),
    { code, updatedAt: Date.now() },
  );
}

export async function getAdminSession(token) {
  const key = senderKey(token);
  const file = path.join(LOCAL_DATA_DIR, "sessions", `${key}.json`);
  const session = await getRecord("whatsapp-docs-admin-sessions", key, file);
  if (!session) return false;
  if (session.expiresAt <= Date.now()) {
    await deleteRecord("whatsapp-docs-admin-sessions", key, file);
    return false;
  }
  return true;
}

export async function createAdminSession(token, expiresAt) {
  const key = senderKey(token);
  return setRecord(
    "whatsapp-docs-admin-sessions",
    key,
    path.join(LOCAL_DATA_DIR, "sessions", `${key}.json`),
    { expiresAt },
  );
}

export async function deleteAdminSession(token) {
  const key = senderKey(token);
  return deleteRecord(
    "whatsapp-docs-admin-sessions",
    key,
    path.join(LOCAL_DATA_DIR, "sessions", `${key}.json`),
  );
}
