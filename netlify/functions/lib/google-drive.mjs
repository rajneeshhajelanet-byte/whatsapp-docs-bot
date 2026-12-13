import { convertDocument, detectPossiblyPersonalData } from "./website-crawler.mjs";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
const GOOGLE_FOLDER = "application/vnd.google-apps.folder";
const MAX_FILES = 250;
const MAX_FOLDERS = 25;
const MAX_DOCUMENTS = 12;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

function assertFolderId(folderId) {
  if (typeof folderId !== "string" || !/^[A-Za-z0-9_-]{10,200}$/.test(folderId)) {
    throw new Error("Google Drive folder ID is invalid.");
  }
}

async function getAccessToken(fetchImpl) {
  const { GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN } = process.env;
  if (!GOOGLE_DRIVE_CLIENT_ID || !GOOGLE_DRIVE_CLIENT_SECRET || !GOOGLE_DRIVE_REFRESH_TOKEN) {
    throw new Error("Google Drive is configured, but OAuth client ID, client secret, and refresh token are missing.");
  }
  const response = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: GOOGLE_DRIVE_CLIENT_ID,
      client_secret: GOOGLE_DRIVE_CLIENT_SECRET,
      refresh_token: GOOGLE_DRIVE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Google Drive OAuth token refresh failed (${response.status}). Check the OAuth credentials and refresh token.`);
  }
  const token = await response.json();
  if (typeof token.access_token !== "string" || !token.access_token) {
    throw new Error("Google Drive OAuth returned no access token.");
  }
  return token.access_token;
}

async function driveRequest(url, accessToken, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403
      ? "Google Drive denied access. Check folder sharing, OAuth consent, and the read-only Drive scope."
      : `Google Drive request failed (${response.status}).`;
    throw new Error(message);
  }
  return response;
}

function fileKind(file) {
  const name = file.name.toLowerCase();
  if (file.mimeType === GOOGLE_DOC) return "google-doc";
  if (file.mimeType === GOOGLE_SHEET) return "google-sheet";
  if (file.mimeType === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (file.mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    name.endsWith(".docx")) return "docx";
  if (file.mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    name.endsWith(".xlsx")) return "xlsx";
  if (file.mimeType === "text/plain" || /\.(md|txt|csv)$/i.test(name)) return "text";
  if (file.mimeType.startsWith("image/") && ["image/jpeg", "image/png", "image/webp"].includes(file.mimeType)) {
    return "image";
  }
  return "";
}

async function listFolder(folderId, accessToken, fetchImpl, found, state, depth = 0) {
  if (depth > 3 || found.length >= MAX_FILES || state.folders >= MAX_FOLDERS) return;
  state.folders += 1;
  let pageToken = "";
  let pages = 0;
  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      pageSize: "100",
      orderBy: "modifiedTime desc",
      fields: "nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink)",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const response = await driveRequest(`${DRIVE_API}/files?${params}`, accessToken, fetchImpl);
    const result = await response.json();
    for (const file of result.files || []) {
      if (file.mimeType === GOOGLE_FOLDER) {
        await listFolder(file.id, accessToken, fetchImpl, found, state, depth + 1);
      } else if (fileKind(file)) {
        found.push(file);
        if (found.length >= MAX_FILES) break;
      }
    }
    pageToken = result.nextPageToken || "";
    pages += 1;
  } while (pageToken && pages < 5 && found.length < MAX_FILES);
}

function rankFiles(files, question) {
  const terms = [...new Set(String(question).toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 2))];
  return files
    .map((file) => ({
      file,
      score: terms.reduce((score, term) => score + (file.name.toLowerCase().includes(term) ? 1 : 0), 0),
    }))
    .sort((a, b) => b.score - a.score ||
      String(b.file.modifiedTime || "").localeCompare(String(a.file.modifiedTime || "")))
    .slice(0, MAX_DOCUMENTS)
    .map(({ file }) => file);
}

async function readFile(file, accessToken, fetchImpl, budget) {
  const kind = fileKind(file);
  let url;
  if (kind === "google-doc") {
    url = `${DRIVE_API}/files/${encodeURIComponent(file.id)}/export?mimeType=text%2Fplain`;
  } else if (kind === "google-sheet") {
    url = `${DRIVE_API}/files/${encodeURIComponent(file.id)}/export?mimeType=application%2Fvnd.openxmlformats-officedocument.spreadsheetml.sheet`;
  } else {
    url = `${DRIVE_API}/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`;
  }
  const response = await driveRequest(url, accessToken, fetchImpl);
  const declaredSize = Number(response.headers.get("content-length") || file.size || 0);
  if (declaredSize > MAX_FILE_BYTES || budget.total + declaredSize > MAX_TOTAL_BYTES) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > MAX_FILE_BYTES || budget.total + buffer.byteLength > MAX_TOTAL_BYTES) return null;
  budget.total += buffer.byteLength;

  const sourceUrl = file.webViewLink || `https://drive.google.com/open?id=${encodeURIComponent(file.id)}`;
  if (kind === "image") {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimeType)) return null;
    return { media: { name: file.name, sourceUrl, mimeType: file.mimeType, data: buffer.toString("base64") } };
  }
  if (kind === "text" || kind === "google-doc") {
    return { document: { name: file.name, sourceUrl, content: buffer.toString("utf8").trim() } };
  }
  const converted = await convertDocument(buffer, kind === "google-sheet" ? "xlsx" : kind);
  if (converted.markdown) {
    return { document: { name: file.name, sourceUrl, content: converted.markdown } };
  }
  if (kind === "pdf") {
    return {
      media: {
        name: file.name,
        sourceUrl,
        mimeType: "application/pdf",
        data: buffer.toString("base64"),
      },
    };
  }
  return null;
}

async function listDriveFiles(source, fetchImpl) {
  assertFolderId(source?.folderId);
  if (source.permissionConfirmed !== true) {
    throw new Error("Google Drive source has no recorded organization permission confirmation.");
  }
  const accessToken = await getAccessToken(fetchImpl);
  const files = [];
  await listFolder(source.folderId, accessToken, fetchImpl, files, { folders: 0 });
  return { accessToken, files };
}

export async function readGoogleDriveSource(source, question, { fetchImpl = globalThis.fetch } = {}) {
  const { accessToken, files } = await listDriveFiles(source, fetchImpl);
  const documents = [];
  const media = [];
  const errors = [];
  const budget = { total: 0 };
  for (const file of rankFiles(files, question)) {
    try {
      const result = await readFile(file, accessToken, fetchImpl, budget);
      if (result?.document?.content) documents.push(result.document);
      if (result?.media) media.push(result.media);
    } catch (error) {
      errors.push({ name: file.name, message: error.message });
    }
  }
  if (errors.length) {
    console.error("Some Google Drive files could not be read", errors);
  }
  return { documents, media: media.slice(0, 3), errors };
}

// The text index skips images, so when answers come from the index the
// pictures in the Drive folder are read here and sent alongside it.
export async function readGoogleDriveImages(source, question, { fetchImpl = globalThis.fetch, limit = 3 } = {}) {
  const { accessToken, files } = await listDriveFiles(source, fetchImpl);
  const images = rankFiles(files.filter((file) => fileKind(file) === "image"), question).slice(0, limit);
  const media = [];
  const errors = [];
  const budget = { total: 0 };
  for (const file of images) {
    try {
      const result = await readFile(file, accessToken, fetchImpl, budget);
      if (result?.media) media.push(result.media);
    } catch (error) {
      errors.push({ name: file.name, message: error.message });
    }
  }
  if (errors.length) {
    console.error("Some Google Drive images could not be read", errors);
  }
  return { documents: [], media, errors };
}

export async function syncGoogleDriveSource(source, { fetchImpl = globalThis.fetch } = {}) {
  const { accessToken, files } = await listDriveFiles(source, fetchImpl);
  const documents = [];
  const errors = [];
  let personalDataSkipped = 0;
  const budget = { total: 0 };
  for (const file of files) {
    try {
      if (fileKind(file) === "image") continue;
      const result = await readFile(file, accessToken, fetchImpl, budget);
      if (!result?.document?.content) continue;
      if (detectPossiblyPersonalData(result.document.content)) {
        personalDataSkipped += 1;
        continue;
      }
      documents.push({
        fileId: file.id,
        name: file.name,
        sourceUrl: result.document.sourceUrl,
        modifiedTime: file.modifiedTime || "",
        content: result.document.content,
      });
    } catch (error) {
      errors.push({ name: file.name, message: error.message });
    }
  }
  return { documents, errors, personalDataSkipped };
}
