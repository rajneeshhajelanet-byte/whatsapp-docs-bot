import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export const INSTITUTE_CODE_PATTERN = /^[A-Z0-9]{2,12}$/;

const ROOT = process.cwd();
const LOCAL_DATA_DIR = path.join(ROOT, ".local-data");
// INSTITUTES_FILE lets tests point at a temporary copy instead of the committed file.
const institutesFile = () => process.env.INSTITUTES_FILE || path.join(ROOT, "institutes.json");
const INSTITUTE_CONFIG_BLOB = "whatsapp-docs-institutes";

// CONTEXT is only set during builds, not when deployed functions run, so detect
// the Netlify runtime directly. Outside Netlify (tests, plain node) use local files.
function isRunningOnNetlify() {
  return Boolean(globalThis.Netlify || process.env.NETLIFY_BLOBS_CONTEXT || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

function isLocalDevelopment() {
  return process.env.NETLIFY_DEV === "true" || process.env.CONTEXT === "dev" || !isRunningOnNetlify();
}

async function getBlobStore(name, options = {}) {
  if (isLocalDevelopment()) return null;
  const { getStore } = await import("@netlify/blobs");
  return options.consistency ? getStore({ name, consistency: options.consistency }) : getStore(name);
}

// Pass { consistency: "strong" } for read-after-write data such as conversation
// state; the default (eventual) can return a value that is several seconds old.
export async function getDataStore(name, options) {
  return getBlobStore(name, options);
}

export function getLocalDataDirectory(...segments) {
  return path.join(LOCAL_DATA_DIR, ...segments);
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
  const registry = await getInstituteRegistry();
  return Object.fromEntries(registry.colleges.map(({ code, name }) => [code, name]));
}

function normalizeRegistry(input) {
  const rawColleges = Array.isArray(input?.colleges)
    ? input.colleges
    : Array.isArray(input)
      ? input
      : Object.entries(input || {})
        .filter(([key, value]) => key !== "phoneNumberIds" && typeof value === "string")
        .map(([code, name]) => ({ code, name }));
  const colleges = rawColleges
    .filter((college) => college && validInstituteCode(String(college.code || "").toUpperCase()))
    .map((college) => {
      const code = String(college.code).toUpperCase();
      const knowledgeSource = typeof college.knowledgeSource === "string"
        ? college.knowledgeSource
        : `docs/${code}`;
      return {
        code,
        name: String(college.name || code),
        knowledgeSource,
        ...(typeof college.whatsappDisplayNumber === "string" && college.whatsappDisplayNumber
          ? { whatsappDisplayNumber: college.whatsappDisplayNumber }
          : {}),
        ...(typeof college.whatsappPhoneNumberId === "string" && college.whatsappPhoneNumberId
          ? { whatsappPhoneNumberId: college.whatsappPhoneNumberId }
          : {}),
        branches: Array.isArray(college.branches)
          ? [...new Set(college.branches
            .filter((branch) => typeof branch === "string")
            .map((branch) => branch.trim())
            .filter((branch) => branch.length >= 2 && branch.length <= 60))].slice(0, 10)
          : [],
        certificateRequestsEnabled: college.certificateRequestsEnabled === true,
        scholarshipsEnabled: college.scholarshipsEnabled === true,
        placementsEnabled: college.placementsEnabled === true,
      };
    });
  const phoneNumberIds = input?.phoneNumberIds && typeof input.phoneNumberIds === "object"
    ? Object.fromEntries(
      Object.entries(input.phoneNumberIds)
        .filter(([phoneNumberId, code]) => phoneNumberId && validInstituteCode(String(code).toUpperCase()))
        .map(([phoneNumberId, code]) => [phoneNumberId, String(code).toUpperCase()]),
    )
    : {};
  const websiteSources = input?.websiteSources && typeof input.websiteSources === "object"
    ? Object.fromEntries(
      Object.entries(input.websiteSources)
        .filter(([code, value]) => validInstituteCode(code) && value && typeof value.url === "string")
        .map(([code, value]) => [code, {
          url: value.url,
          maxPages: Number.isInteger(value.maxPages) ? value.maxPages : 200,
          includeFiles: value.includeFiles !== false,
          weekly: value.weekly === true,
          permissionConfirmed: value.permissionConfirmed === true,
        }]),
    )
    : {};
  const liveWebsiteSources = input?.liveWebsiteSources && typeof input.liveWebsiteSources === "object"
    ? Object.fromEntries(
      Object.entries(input.liveWebsiteSources)
        .filter(([code, value]) => validInstituteCode(code) && value?.permissionConfirmed === true)
        .map(([code, value]) => [code, {
          urls: Array.isArray(value.urls)
            ? [...new Set(value.urls.filter((url) => typeof url === "string").map((url) => url.trim()).filter(Boolean))].slice(0, 3)
            : [],
          permissionConfirmed: true,
        }])
        .filter(([, value]) => value.urls.length > 0),
    )
    : {};
  const googleDriveSources = input?.googleDriveSources && typeof input.googleDriveSources === "object"
    ? Object.fromEntries(
      Object.entries(input.googleDriveSources)
        .filter(([code, value]) => validInstituteCode(code) && value?.permissionConfirmed === true &&
          typeof value.folderId === "string" && /^[A-Za-z0-9_-]{10,200}$/.test(value.folderId))
        .map(([code, value]) => [code, {
          folderId: value.folderId,
          permissionConfirmed: true,
        }]),
    )
    : {};
  return { colleges, phoneNumberIds, websiteSources, liveWebsiteSources, googleDriveSources };
}

function mergeRegistries(defaults, saved) {
  const colleges = new Map(defaults.colleges.map((college) => [college.code, college]));
  for (const college of saved.colleges) {
    const configured = colleges.get(college.code);
    colleges.set(college.code, {
      ...configured,
      ...college,
      branches: college.branches?.length ? college.branches : configured?.branches || [],
    });
  }
  return {
    colleges: [...colleges.values()],
    phoneNumberIds: { ...defaults.phoneNumberIds, ...saved.phoneNumberIds },
    websiteSources: { ...defaults.websiteSources, ...saved.websiteSources },
    liveWebsiteSources: { ...defaults.liveWebsiteSources, ...saved.liveWebsiteSources },
    googleDriveSources: { ...defaults.googleDriveSources, ...saved.googleDriveSources },
  };
}

export async function getInstituteRegistry() {
  const configured = normalizeRegistry(await readJsonFile(institutesFile(), {}));
  const store = await getBlobStore(INSTITUTE_CONFIG_BLOB);
  if (!store) return configured;
  const saved = await store.get("index", { type: "json" });
  return saved ? mergeRegistries(configured, normalizeRegistry(saved)) : configured;
}

export async function saveInstituteRegistry(registry) {
  const normalized = normalizeRegistry(registry);
  const store = await getBlobStore(INSTITUTE_CONFIG_BLOB);
  if (store) {
    await store.setJSON("index", normalized);
    return;
  }
  await writeJsonFile(institutesFile(), normalized);
}

export function getKnowledgeSourceKey(knowledgeSource) {
  if (typeof knowledgeSource !== "string" || !knowledgeSource.startsWith("docs/")) {
    throw new Error("College knowledgeSource must be a path under docs/");
  }
  const relativePath = knowledgeSource.slice("docs/".length);
  const segments = relativePath.split("/");
  if (!relativePath || segments.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) {
    throw new Error("College knowledgeSource contains an invalid path");
  }
  return segments.join("/");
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

export async function listInstituteDocs(code, knowledgeSource = `docs/${code}`) {
  const sourceKey = getKnowledgeSourceKey(knowledgeSource);
  const localDocs = await collectLocalDocs(path.join(ROOT, "docs", ...sourceKey.split("/")));
  const byName = new Map(localDocs.map((doc) => [doc.name, doc]));
  const store = await getBlobStore("whatsapp-docs-files");
  if (store) {
    const { blobs = [] } = await store.list({ prefix: `${sourceKey}/` });
    for (const blob of blobs) {
      const name = blob.key.slice(sourceKey.length + 1);
      if (!/\.(md|txt)$/i.test(name)) continue;
      const content = await store.get(blob.key, { type: "text" });
      if (content !== null) byName.set(name, { name, content });
    }
  }
  const { getPublishedWebsiteDocuments } = await import("./website-import-store.mjs");
  const imported = await getPublishedWebsiteDocuments(code, knowledgeSource);
  for (const doc of imported) {
    byName.set(doc.name, { name: doc.name, content: doc.content });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveInstituteDoc(code, name, content, knowledgeSource = `docs/${code}`) {
  const sourceKey = getKnowledgeSourceKey(knowledgeSource);
  const key = `${sourceKey}/${name}`;
  const store = await getBlobStore("whatsapp-docs-files");
  if (store) {
    await store.set(key, content, { metadata: { contentType: "text/plain; charset=utf-8" } });
    return;
  }
  const destination = path.join(ROOT, "docs", ...sourceKey.split("/"), name);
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

export async function setSenderInstitute(sender, code, { welcomed, source } = {}) {
  const key = senderKey(sender);
  const localFile = path.join(LOCAL_DATA_DIR, "senders", `${key}.json`);
  const previous = await getRecord("whatsapp-docs-senders", key, localFile);
  return setRecord(
    "whatsapp-docs-senders",
    key,
    localFile,
    {
      code,
      welcomed: welcomed ?? Boolean(previous?.welcomed),
      source: source ?? previous?.source ?? "direct",
      updatedAt: Date.now(),
    },
  );
}

/** WhatsApp "from" format: digits with country code. A bare 10-digit number is taken as Indian (+91). */
export function normalizeWhatsAppNumber(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 10) digits = `91${digits}`;
  return /^\d{11,15}$/.test(digits) ? digits : null;
}

/** Admin override: this phone number is answered only from `code`'s data, whatever it types. */
export async function setAdminSenderMapping(sender, code) {
  return setSenderInstitute(sender, code, { source: "admin" });
}

export async function clearSenderInstitute(sender) {
  const key = senderKey(sender);
  return deleteRecord("whatsapp-docs-senders", key, path.join(LOCAL_DATA_DIR, "senders", `${key}.json`));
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
  return session;
}

export async function createAdminSession(token, expiresAt, identity = {}) {
  const key = senderKey(token);
  return setRecord(
    "whatsapp-docs-admin-sessions",
    key,
    path.join(LOCAL_DATA_DIR, "sessions", `${key}.json`),
    { expiresAt, ...identity },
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
