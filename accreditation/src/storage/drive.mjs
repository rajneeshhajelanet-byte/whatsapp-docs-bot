// Google Shared Drive via a service account. The service account must be added as
// "Content manager" on the college's Shared Drive; service accounts have no storage quota of
// their own, so uploads into a normal My Drive folder fail. The key lives only in the Cloudflare
// secret GDRIVE_SERVICE_ACCOUNT (the JSON key file); never in code or D1.

import { safeFileName } from "./paths.mjs";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const tokenCache = new Map(); // client_email -> { token, expiresAt }

export function serviceAccount(env) {
  if (!env.GDRIVE_SERVICE_ACCOUNT) return null;
  const key = JSON.parse(env.GDRIVE_SERVICE_ACCOUNT);
  if (!key.client_email || !key.private_key) throw new Error("GDRIVE_SERVICE_ACCOUNT is not a service account key.");
  return key;
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = (text) => b64url(new TextEncoder().encode(text));

async function accessToken(env, fetchImpl) {
  const key = serviceAccount(env);
  if (!key) throw new Error("Google Drive is not configured (GDRIVE_SERVICE_ACCOUNT secret missing).");
  const cached = tokenCache.get(key.client_email);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64urlText(JSON.stringify({
    iss: key.client_email, scope: "https://www.googleapis.com/auth/drive", aud: TOKEN_URL, iat: now, exp: now + 3600,
  }))}`;
  const pem = key.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(unsigned));
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(signature)}` }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error(`Google token request failed (${response.status}).`);
  tokenCache.set(key.client_email, { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 });
  return data.access_token;
}

async function driveError(response, action) {
  const data = await response.json().catch(() => ({}));
  const reason = data?.error?.errors?.[0]?.reason || data?.error?.status || "";
  if (response.status === 404) return new Error(`${action}: Shared Drive or folder not found. Check the Shared Drive ID and that the service account was added to it.`);
  if (response.status === 403) {
    if (/storageQuotaExceeded/i.test(reason)) return new Error(`${action}: service accounts cannot store files in My Drive; use a Shared Drive.`);
    return new Error(`${action}: permission denied. Add the service account as Content manager on the Shared Drive.`);
  }
  return new Error(`${action} failed (${response.status}${reason ? ` ${reason}` : ""}).`);
}

export function createDriveAdapter(env, config, { fetchImpl = globalThis.fetch } = {}) {
  const driveId = config?.shared_drive_id;
  const call = async (url, init = {}, action = "Google Drive request") => {
    const token = await accessToken(env, fetchImpl);
    const response = await fetchImpl(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
    if (!response.ok) throw await driveError(response, action);
    return response;
  };

  async function ensureFolder(segments) {
    if (!driveId) throw new Error("No Shared Drive ID is set for this institute.");
    let parent = driveId;
    for (const name of segments) {
      const q = `name = '${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and '${parent}' in parents and mimeType = '${FOLDER}' and trashed = false`;
      const params = new URLSearchParams({
        q, corpora: "drive", driveId, includeItemsFromAllDrives: "true", supportsAllDrives: "true", fields: "files(id,name)", pageSize: "1",
      });
      const found = await (await call(`${API}/files?${params}`, {}, "Finding folder")).json();
      if (found.files?.length) {
        parent = found.files[0].id;
        continue;
      }
      const created = await (await call(`${API}/files?supportsAllDrives=true&fields=id`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }),
      }, "Creating folder")).json();
      parent = created.id;
    }
    return parent;
  }

  return {
    async upload({ folder, name, mimeType, bytes }) {
      const parentId = await ensureFolder(folder);
      const boundary = `evidence-${crypto.randomUUID()}`;
      const encoder = new TextEncoder();
      const head = encoder.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({
        name: safeFileName(name), parents: [parentId],
      })}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`);
      const tail = encoder.encode(`\r\n--${boundary}--`);
      const body = new Uint8Array(head.length + bytes.length + tail.length);
      body.set(head, 0);
      body.set(bytes, head.length);
      body.set(tail, head.length + bytes.length);
      const uploaded = await (await call(`${UPLOAD}?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink`, {
        method: "POST",
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body,
      }, "Uploading to Google Drive")).json();
      if (!uploaded.id) throw new Error("Google Drive did not return a file id.");
      return { fileId: uploaded.id, path: folder.join("/"), externalUrl: uploaded.webViewLink || null };
    },
    async read(ref) {
      const response = await call(`${API}/files/${encodeURIComponent(ref.file_id)}?alt=media&supportsAllDrives=true`, {}, "Reading from Google Drive");
      return { body: response.body, contentType: ref.mime_type };
    },
    async delete(ref) {
      if (!ref.file_id) return;
      // Content managers can trash (not permanently delete) Shared Drive files.
      await call(`${API}/files/${encodeURIComponent(ref.file_id)}?supportsAllDrives=true`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trashed: true }),
      }, "Removing from Google Drive");
    },
    async check() {
      await call(`${API}/drives/${encodeURIComponent(driveId || "missing")}?fields=id,name`, {}, "Opening the Shared Drive");
      return { ok: true };
    },
  };
}
