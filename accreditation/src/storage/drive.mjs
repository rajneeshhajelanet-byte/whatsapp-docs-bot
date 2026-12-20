// Google Drive storage, in one of two modes (credentials live only in Cloudflare secrets, never in
// code or D1):
//
//  personal: a Google account's OWN Drive (works with a free Gmail). Secrets GDRIVE_OAUTH_CLIENT_ID,
//            GDRIVE_OAUTH_CLIENT_SECRET, GDRIVE_OAUTH_REFRESH_TOKEN; the token has only the
//            drive.file scope, so the Worker can see and change ONLY files it created itself.
//            Files go to My Drive/<root folder>/<COLLEGE>/<year>/<record type>/<record title>.
//  shared:   a Google Workspace Shared Drive per college via a service account (GDRIVE_SERVICE_ACCOUNT).
//            Service accounts have no storage quota of their own, so they need a Shared Drive.
//
// personal wins when both are configured.

import { safeFileName } from "./paths.mjs";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const tokenCache = new Map(); // client_email | "oauth" -> { token, expiresAt }

function oauthCredentials(env) {
  const { GDRIVE_OAUTH_CLIENT_ID: clientId, GDRIVE_OAUTH_CLIENT_SECRET: clientSecret, GDRIVE_OAUTH_REFRESH_TOKEN: refreshToken } = env;
  return clientId && clientSecret && refreshToken ? { clientId, clientSecret, refreshToken } : null;
}

/** "personal" (own Drive via OAuth), "shared" (Shared Drive via service account) or null. */
export function driveMode(env) {
  if (oauthCredentials(env)) return "personal";
  if (env.GDRIVE_SERVICE_ACCOUNT) return "shared";
  return null;
}

export function serviceAccount(env) {
  if (!env.GDRIVE_SERVICE_ACCOUNT) return null;
  const key = JSON.parse(env.GDRIVE_SERVICE_ACCOUNT);
  if (!key.client_email || !key.private_key) throw new Error("GDRIVE_SERVICE_ACCOUNT is not a service account key.");
  return key;
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = (text) => b64url(new TextEncoder().encode(text));

async function oauthAccessToken(creds, fetchImpl) {
  const cached = tokenCache.get("oauth");
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: creds.clientId, client_secret: creds.clientSecret, refresh_token: creds.refreshToken,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(data.error === "invalid_grant"
      ? "The Google Drive login has expired or was revoked. Create a new refresh token and run setup again."
      : `Google token request failed (${response.status}${data.error ? ` ${data.error}` : ""}).`);
  }
  tokenCache.set("oauth", { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 });
  return data.access_token;
}

async function accessToken(env, fetchImpl) {
  const creds = oauthCredentials(env);
  if (creds) return oauthAccessToken(creds, fetchImpl);
  const key = serviceAccount(env);
  if (!key) throw new Error("Google Drive is not configured on the server (no Google login or service account secret).");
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

async function driveError(response, action, personal) {
  const data = await response.json().catch(() => ({}));
  const reason = data?.error?.errors?.[0]?.reason || data?.error?.status || "";
  if (personal) {
    if (response.status === 403 && /storageQuotaExceeded/i.test(reason)) return new Error(`${action}: the Google Drive is full.`);
    if (response.status === 403 || response.status === 401) return new Error(`${action}: Google refused access (${reason || response.status}). Check that the Drive login was given the drive.file permission.`);
    if (response.status === 404) return new Error(`${action}: folder or file not found in Google Drive (it may have been deleted).`);
  }
  if (response.status === 404) return new Error(`${action}: Shared Drive or folder not found. Check the Shared Drive ID and that the service account was added to it.`);
  if (response.status === 403) {
    if (/storageQuotaExceeded/i.test(reason)) return new Error(`${action}: service accounts cannot store files in My Drive; use a Shared Drive.`);
    return new Error(`${action}: permission denied. Add the service account as Content manager on the Shared Drive.`);
  }
  return new Error(`${action} failed (${response.status}${reason ? ` ${reason}` : ""}).`);
}

export function createDriveAdapter(env, config, { fetchImpl = globalThis.fetch } = {}) {
  const personal = driveMode(env) === "personal";
  const driveId = personal ? null : config?.shared_drive_id;
  const call = async (url, init = {}, action = "Google Drive request") => {
    const token = await accessToken(env, fetchImpl);
    const response = await fetchImpl(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
    if (!response.ok) throw await driveError(response, action, personal);
    return response;
  };

  // personal: My Drive/<root>/<COLLEGE>/... (one Drive holds every college, so the college is a folder).
  // shared:   <Shared Drive>/<root>/...       (the Shared Drive itself belongs to one college).
  async function ensureFolder(segments, collegeId) {
    if (!personal && !driveId) throw new Error("No Shared Drive ID is set for this institute.");
    const path = personal ? [segments[0], collegeId || "unknown", ...segments.slice(1)] : segments;
    let parent = personal ? "root" : driveId;
    for (const name of path) {
      const q = `name = '${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and '${parent}' in parents and mimeType = '${FOLDER}' and trashed = false`;
      const params = new URLSearchParams(personal
        ? { q, spaces: "drive", fields: "files(id,name)", pageSize: "1" }
        : { q, corpora: "drive", driveId, includeItemsFromAllDrives: "true", supportsAllDrives: "true", fields: "files(id,name)", pageSize: "1" });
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
    async upload({ collegeId, folder, name, mimeType, bytes }) {
      const parentId = await ensureFolder(folder, collegeId);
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
      const path = personal ? [folder[0], collegeId, ...folder.slice(1)].join("/") : folder.join("/");
      return { fileId: uploaded.id, path, externalUrl: uploaded.webViewLink || null };
    },
    async read(ref) {
      const response = await call(`${API}/files/${encodeURIComponent(ref.file_id)}?alt=media&supportsAllDrives=true`, {}, "Reading from Google Drive");
      return { body: response.body, contentType: ref.mime_type };
    },
    async delete(ref) {
      if (!ref.file_id) return;
      // Trash rather than permanently delete (Shared Drive content managers can only trash).
      await call(`${API}/files/${encodeURIComponent(ref.file_id)}?supportsAllDrives=true`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trashed: true }),
      }, "Removing from Google Drive");
    },
    async check() {
      if (personal) {
        await call(`${API}/about?fields=user(emailAddress)`, {}, "Opening Google Drive");
        return { ok: true };
      }
      await call(`${API}/drives/${encodeURIComponent(driveId || "missing")}?fields=id,name`, {}, "Opening the Shared Drive");
      return { ok: true };
    },
  };
}
