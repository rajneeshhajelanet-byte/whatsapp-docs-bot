import crypto from "node:crypto";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const GOOGLE_SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder";
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_FOLDERS = 150;
const MAX_FOLDER_DEPTH = 6;

function assertDriveId(id, label = "Google Drive ID") {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{10,200}$/.test(id)) {
    throw new Error(`${label} is invalid.`);
  }
}

export async function refreshWorkspaceAccessToken(refreshToken, fetchImpl = fetch) {
  const { GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET } = process.env;
  if (!GOOGLE_DRIVE_CLIENT_ID || !GOOGLE_DRIVE_CLIENT_SECRET || !refreshToken) {
    throw new Error("Google Drive OAuth is not configured or connected.");
  }
  const response = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: GOOGLE_DRIVE_CLIENT_ID,
      client_secret: GOOGLE_DRIVE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Google Drive token refresh failed (${response.status}).`);
  const result = await response.json();
  if (typeof result.access_token !== "string" || !result.access_token) {
    throw new Error("Google did not return a Drive access token.");
  }
  return result.access_token;
}

async function driveFetch(url, accessToken, fetchImpl = fetch, init = {}) {
  const response = await fetchImpl(url, {
    ...init,
    headers: { Authorization: `Bearer ${accessToken}`, ...init.headers },
    signal: init.signal || AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const error = new Error(`Google Drive request failed (${response.status}). Check the connected account's folder access.`);
    error.status = response.status;
    throw error;
  }
  return response;
}

async function getFile(fileId, accessToken, fetchImpl) {
  assertDriveId(fileId, "File or folder ID");
  const url = new URL(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`);
  url.searchParams.set("fields", "id,name,mimeType,parents,size,trashed,appProperties,webViewLink");
  url.searchParams.set("supportsAllDrives", "true");
  return (await driveFetch(url, accessToken, fetchImpl)).json();
}

async function isInsideRoot(fileId, rootFolderId, accessToken, fetchImpl) {
  assertDriveId(rootFolderId, "Institute parent folder ID");
  let current = await getFile(fileId, accessToken, fetchImpl);
  const seen = new Set();
  for (let depth = 0; depth <= MAX_FOLDER_DEPTH; depth += 1) {
    if (current.id === rootFolderId) return true;
    if (!Array.isArray(current.parents) || current.parents.length === 0) return false;
    const parentId = current.parents[0];
    if (seen.has(parentId)) return false;
    seen.add(parentId);
    current = await getFile(parentId, accessToken, fetchImpl);
  }
  return false;
}

async function listChildren(parentId, accessToken, fetchImpl) {
  const files = [];
  let pageToken = "";
  do {
    const url = new URL(`${DRIVE_API}/files`);
    url.searchParams.set("q", `'${parentId}' in parents and trashed = false`);
    url.searchParams.set("pageSize", "100");
    url.searchParams.set("orderBy", "name");
    url.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,parents,size,webViewLink)");
    url.searchParams.set("supportsAllDrives", "true");
    url.searchParams.set("includeItemsFromAllDrives", "true");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const result = await (await driveFetch(url, accessToken, fetchImpl)).json();
    files.push(...(result.files || []));
    pageToken = result.nextPageToken || "";
  } while (pageToken && files.length < 500);
  return files;
}

export async function listWorkspaceFolders(rootFolderId, accessToken, { fetchImpl = fetch } = {}) {
  assertDriveId(rootFolderId, "Institute parent folder ID");
  const root = await getFile(rootFolderId, accessToken, fetchImpl);
  if (root.mimeType !== GOOGLE_FOLDER_MIME || root.trashed) {
    throw new Error("The configured institute parent is not an available Drive folder.");
  }
  const folders = [];
  const queue = [{ id: root.id, path: root.name, depth: 0 }];
  const visited = new Set([root.id]);
  while (queue.length && folders.length < MAX_FOLDERS) {
    const batch = queue.splice(0, 8);
    const childrenByParent = await Promise.all(batch.map(async (parent) => ({
      parent,
      children: parent.depth < MAX_FOLDER_DEPTH
        ? await listChildren(parent.id, accessToken, fetchImpl)
        : [],
    })));
    for (const { parent, children } of childrenByParent) {
      for (const child of children) {
        if (child.mimeType !== GOOGLE_FOLDER_MIME || visited.has(child.id)) continue;
        visited.add(child.id);
        const item = { id: child.id, name: child.name, path: `${parent.path}/${child.name}` };
        folders.push(item);
        queue.push({ id: child.id, path: item.path, depth: parent.depth + 1 });
        if (folders.length >= MAX_FOLDERS) break;
      }
      if (folders.length >= MAX_FOLDERS) break;
    }
  }
  return folders;
}

export async function listWorkspaceSpreadsheets(folderId, rootFolderId, accessToken, { fetchImpl = fetch } = {}) {
  assertDriveId(folderId, "Input folder ID");
  if (!(await isInsideRoot(folderId, rootFolderId, accessToken, fetchImpl))) {
    throw new Error("Choose a folder inside this institute's configured Drive parent.");
  }
  const files = await listChildren(folderId, accessToken, fetchImpl);
  return files
    .filter((file) => file.mimeType === XLSX_MIME || file.mimeType === GOOGLE_SHEET_MIME)
    .map(({ id, name, mimeType, size, webViewLink }) => ({
      id, name, mimeType, size: Number(size || 0), webViewLink: webViewLink || "",
    }));
}

export async function downloadWorkspaceSpreadsheet(
  fileId,
  inputFolderId,
  rootFolderId,
  accessToken,
  { fetchImpl = fetch } = {},
) {
  assertDriveId(fileId, "Spreadsheet file ID");
  assertDriveId(inputFolderId, "Input folder ID");
  if (!(await isInsideRoot(inputFolderId, rootFolderId, accessToken, fetchImpl))) {
    throw new Error("Choose an input folder inside this institute's configured Drive parent.");
  }
  const metadata = await getFile(fileId, accessToken, fetchImpl);
  if (metadata.trashed || !metadata.parents?.includes(inputFolderId) ||
      ![XLSX_MIME, GOOGLE_SHEET_MIME].includes(metadata.mimeType)) {
    throw new Error("The selected spreadsheet is not in the configured input folder.");
  }
  if (Number(metadata.size || 0) > MAX_FILE_BYTES) {
    throw new Error("Spreadsheet exceeds the 12 MB processing limit.");
  }
  const url = metadata.mimeType === GOOGLE_SHEET_MIME
    ? new URL(`${DRIVE_API}/files/${encodeURIComponent(fileId)}/export`)
    : new URL(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`);
  if (metadata.mimeType === GOOGLE_SHEET_MIME) {
    url.searchParams.set("mimeType", XLSX_MIME);
  } else {
    url.searchParams.set("alt", "media");
    url.searchParams.set("supportsAllDrives", "true");
  }
  const response = await driveFetch(url, accessToken, fetchImpl);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Spreadsheet exceeds the 12 MB processing limit.");
  return { bytes, name: metadata.name };
}

export async function uploadWorkspaceSpreadsheet(
  folderId,
  rootFolderId,
  chatId,
  filename,
  bytes,
  accessToken,
  { fetchImpl = fetch } = {},
) {
  assertDriveId(folderId, "Output folder ID");
  assertDriveId(chatId, "Chat ID");
  if (!(await isInsideRoot(folderId, rootFolderId, accessToken, fetchImpl))) {
    throw new Error("Choose an output folder inside this institute's configured Drive parent.");
  }
  if (bytes.byteLength > MAX_FILE_BYTES * 4) throw new Error("Generated spreadsheet exceeds the upload limit.");
  const boundary = `workspace_${crypto.randomUUID()}`;
  const metadata = {
    name: filename,
    mimeType: XLSX_MIME,
    parents: [folderId],
    appProperties: { workspaceGeneratedBy: "whatsapp-docs-bot", workspaceChatId: chatId },
  };
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: ${XLSX_MIME}\r\n\r\n`),
    Buffer.from(bytes),
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const url = new URL("https://www.googleapis.com/upload/drive/v3/files");
  url.searchParams.set("uploadType", "multipart");
  url.searchParams.set("fields", "id,name,webViewLink,parents,appProperties");
  url.searchParams.set("supportsAllDrives", "true");
  const result = await (await driveFetch(url, accessToken, fetchImpl, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  })).json();
  return result;
}

export async function trashWorkspaceOutput(fileId, rootFolderId, chatId, accessToken, { fetchImpl = fetch } = {}) {
  assertDriveId(fileId, "Generated file ID");
  let metadata;
  try {
    metadata = await getFile(fileId, accessToken, fetchImpl);
  } catch (error) {
    if (error.status === 404) return;
    throw error;
  }
  if (metadata.trashed) return;
  if (metadata.appProperties?.workspaceGeneratedBy !== "whatsapp-docs-bot" ||
      metadata.appProperties?.workspaceChatId !== chatId ||
      !(await isInsideRoot(metadata.id, rootFolderId, accessToken, fetchImpl))) {
    throw new Error("Refusing to trash a file that is not this chat's generated output.");
  }
  const url = new URL(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`);
  url.searchParams.set("supportsAllDrives", "true");
  await driveFetch(url, accessToken, fetchImpl, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ trashed: true }),
  });
}
