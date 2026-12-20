// Accreditation records + evidence files. Called server-to-server by Netlify (Bearer
// ACCREDITATION_TOKEN), except /files/view, which only accepts short-lived signed links.
// D1 holds record data and file references; file bytes go to the institute's storage adapter.

import { activeStaffByPhone, assertCollegeId, assertId, forCollege } from "./db.mjs";
import { verifyViewUrl } from "./links.mjs";
import { effectiveStorageType, evidenceFolder, storageFor, STORAGE_TYPES } from "./storage/index.mjs";
import { driveMode, serviceAccount } from "./storage/drive.mjs";

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

function authorized(request, env) {
  const expected = env.ACCREDITATION_TOKEN || "";
  const given = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** files row -> what Netlify/the admin page sees. */
function publicFile(row) {
  if (!row) return null;
  return {
    ...JSON.parse(row.doc || "{}"),
    id: row.id,
    recordId: row.record_id,
    storageType: row.storage_type,
    path: row.path,
    originalFilename: row.name,
    mimeType: row.mime_type,
    size: row.size,
    sha256: row.sha256,
    uploadStatus: row.upload_status,
    uploadError: row.upload_error,
    externalUrl: row.external_url,
  };
}

function decodeMeta(header) {
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(header || ""), (c) => c.charCodeAt(0))));
  } catch {
    throw new Error("x-upload-meta header is not valid base64 JSON.");
  }
}

/**
 * Upload one evidence file. Always records the attempt: on failure the row is saved with
 * upload_status "failed" (so the admin page can show Retry) and the response is 502.
 */
async function upload(request, env) {
  const meta = decodeMeta(request.headers.get("x-upload-meta"));
  const scoped = forCollege(env, assertCollegeId(meta.collegeId));
  const fileRowId = assertId(meta.id || crypto.randomUUID());
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_UPLOAD_BYTES) return json({ error: "File is larger than 25 MB." }, 413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_UPLOAD_BYTES) return json({ error: "Send the file bytes (max 25 MB)." }, 400);

  if (!(await scoped.canUseFileId(fileRowId))) return json({ error: "That file id belongs to another institute." }, 400);
  const existing = await scoped.getFile(fileRowId);
  const config = await scoped.getStorageConfig();
  const storage = storageFor(env, config);
  const folder = evidenceFolder({
    rootFolder: config.root_folder,
    academicYear: meta.academicYear,
    entityType: meta.entityType,
    title: meta.recordTitle,
  });
  const base = {
    id: fileRowId,
    record_id: meta.recordId || existing?.record_id || null,
    storage_type: storage.type,
    path: folder.join("/"),
    name: String(meta.name || "evidence").slice(0, 200),
    mime_type: String(meta.mimeType || "application/octet-stream").slice(0, 100),
    size: bytes.length,
    sha256: await sha256Hex(bytes),
    doc: meta.doc || (existing ? JSON.parse(existing.doc) : {}),
    created_at: existing?.created_at,
  };
  try {
    const stored = await storage.upload({ collegeId: scoped.collegeId, fileRowId, folder, name: base.name, mimeType: base.mime_type, bytes });
    // Replace: remove the previous copy only after the new one is safely stored.
    if (existing?.upload_status === "uploaded" && existing.file_id && existing.file_id !== stored.fileId) {
      await storageFor(env, { ...config, storage_type: existing.storage_type }).delete(existing)
        .catch((error) => console.warn("old evidence copy not removed", fileRowId, error.message));
    }
    const row = await scoped.putFile({ ...base, file_id: stored.fileId, path: stored.path, external_url: stored.externalUrl || null, upload_status: "uploaded" });
    return json({ file: publicFile(row) }, 201);
  } catch (error) {
    console.error("evidence upload failed", scoped.collegeId, storage.type, error.message);
    const row = await scoped.putFile({ ...base, file_id: null, upload_status: "failed", upload_error: error.message.slice(0, 300) });
    return json({ error: error.message, file: publicFile(row) }, 502);
  }
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const q = (name) => url.searchParams.get(name) || "";

  if (request.method === "POST" && path === "/files/upload") return upload(request, env);

  if (request.method === "GET") {
    if (path === "/storage/info") {
      return json({ storageTypes: STORAGE_TYPES, serviceAccountEmail: serviceAccount(env)?.client_email || null,
        driveMode: driveMode(env), r2Available: Boolean(env.EVIDENCE_BUCKET) });
    }
    if (path === "/staff/by-phone") return json({ members: await activeStaffByPhone(env, q("phone")) });
    const scoped = forCollege(env, assertCollegeId(q("collegeId")));
    if (path === "/staff") return json({ members: await scoped.listStaff() });
    if (path === "/records") {
      return json({ records: await scoped.listRecords({ entityType: q("entityType"), academicYear: q("academicYear"), status: q("status") }) });
    }
    if (path === "/records/one") return json({ record: await scoped.getRecord(q("id")) });
    if (path === "/records/counts") return json({ counts: await scoped.countRecords(["pending", "staff_confirmed"]) });
    if (path === "/files") return json({ files: (await scoped.listFiles({ recordId: q("recordId"), uploadStatus: q("uploadStatus") })).map(publicFile) });
    if (path === "/files/one") return json({ file: publicFile(await scoped.getFile(q("id"))) });
    if (path === "/files/bytes") {
      const row = await scoped.getFile(q("id"));
      if (!row || row.upload_status !== "uploaded") return json({ error: "File not found." }, 404);
      const config = await scoped.getStorageConfig();
      const { body } = await storageFor(env, { ...config, storage_type: row.storage_type }).read(row);
      return new Response(body, { headers: { "Content-Type": row.mime_type, "Cache-Control": "no-store" } });
    }
    if (path === "/storage") {
      const config = await scoped.getStorageConfig();
      return json({ storageType: effectiveStorageType(env, config), sharedDriveId: config.shared_drive_id, rootFolder: config.root_folder,
        serviceAccountEmail: serviceAccount(env)?.client_email || null, driveMode: driveMode(env) });
    }
    return json({ error: "Not found." }, 404);
  }

  if (request.method !== "POST") return json({ error: "Not found." }, 404);
  const body = await request.json();
  const scoped = forCollege(env, assertCollegeId(body.collegeId));

  if (path === "/staff/put") return json({ member: await scoped.putStaff(body.member || {}) });
  if (path === "/staff/delete") {
    await scoped.deleteStaff(body.id);
    return json({ ok: true });
  }
  if (path === "/records/put") return json({ record: await scoped.putRecord(body.record || {}) });
  if (path === "/records/delete") {
    await scoped.deleteRecord(body.id);
    return json({ ok: true });
  }
  if (path === "/files/update") {
    const row = await scoped.updateFileDoc(assertId(body.id), { doc: body.doc, recordId: body.recordId });
    return row ? json({ file: publicFile(row) }) : json({ error: "File not found." }, 404);
  }
  if (path === "/files/link") {
    const row = await scoped.getFile(assertId(body.id));
    if (!row || row.upload_status !== "uploaded") return json({ error: "File not found or not uploaded." }, 404);
    const storage = storageFor(env, { storage_type: row.storage_type });
    return json({ ...(await storage.getViewLink(row, { origin: url.origin, expiresInSeconds: Number(body.expiresInSeconds) || 300 })), externalUrl: row.external_url });
  }
  if (path === "/files/delete") {
    const row = await scoped.getFile(assertId(body.id));
    if (row) {
      const config = await scoped.getStorageConfig();
      if (row.upload_status === "uploaded") await storageFor(env, { ...config, storage_type: row.storage_type }).delete(row);
      await scoped.deleteFile(row.id);
    }
    return json({ ok: true });
  }
  if (path === "/storage") {
    const storageType = String(body.storageType || "");
    if (!STORAGE_TYPES.includes(storageType)) return json({ error: "storageType must be r2 or google_drive." }, 400);
    const sharedDriveId = String(body.sharedDriveId || "").trim();
    const mode = driveMode(env);
    if (storageType === "google_drive") {
      if (!mode) return json({ error: "Google Drive is not set up on the server yet (no Google login or service account secret)." }, 400);
      if (mode === "shared" && !/^[A-Za-z0-9_-]{10,100}$/.test(sharedDriveId)) return json({ error: "Enter the Shared Drive ID (from its URL)." }, 400);
    }
    if (storageType === "r2" && !env.EVIDENCE_BUCKET) return json({ error: "Private cloud storage (R2) is not enabled on this server. Choose Google Drive." }, 400);
    const keepDriveId = storageType === "google_drive" && mode === "shared";
    const config = await scoped.setStorageConfig({ storageType, sharedDriveId: keepDriveId ? sharedDriveId : null, rootFolder: body.rootFolder });
    return json({ storageType: config.storage_type, sharedDriveId: config.shared_drive_id, rootFolder: config.root_folder });
  }
  if (path === "/storage/test") {
    // Write, read back and remove a tiny file, proving the institute's storage really works.
    const config = await scoped.getStorageConfig();
    const storage = storageFor(env, config);
    const folder = evidenceFolder({ rootFolder: config.root_folder, academicYear: "connection-test", entityType: "test", title: "test" });
    try {
      const stored = await storage.upload({
        collegeId: scoped.collegeId, fileRowId: `test-${crypto.randomUUID()}`, folder, name: "connection-test.txt",
        mimeType: "text/plain", bytes: new TextEncoder().encode(`Storage test ${new Date().toISOString()}`),
      });
      await storage.delete({ file_id: stored.fileId });
      return json({ ok: true, storageType: storage.type, path: stored.path });
    } catch (error) {
      return json({ ok: false, storageType: storage.type, error: error.message });
    }
  }
  return json({ error: "Not found." }, 404);
}

const INLINE_TYPES = /^(image\/(png|jpe?g|gif|webp|heic|heif)|application\/pdf|text\/plain)$/i;

async function serveSignedFile(request, env) {
  const url = new URL(request.url);
  const link = await verifyViewUrl(env, url);
  if (!link) return new Response("This link has expired. Open the file again from the admin page.", { status: 403 });
  try {
    const scoped = forCollege(env, link.collegeId);
    const row = await scoped.getFile(link.fileId);
    if (!row || row.upload_status !== "uploaded") return new Response("File not found.", { status: 404 });
    const config = await scoped.getStorageConfig();
    const { body } = await storageFor(env, { ...config, storage_type: row.storage_type }).read(row);
    const inline = INLINE_TYPES.test(row.mime_type);
    const isPdf = /pdf/i.test(row.mime_type);
    const headers = {
      // Anything that is not an image, PDF or plain text downloads instead of rendering on our origin.
      "Content-Type": inline ? row.mime_type : "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${row.name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
    // Chrome will not render a PDF under a sandbox CSP, so PDFs get the plain default-src rule.
    headers["Content-Security-Policy"] = isPdf ? "default-src 'none'; object-src 'self'" : "default-src 'none'; img-src 'self'; sandbox";
    return new Response(body, { headers });
  } catch (error) {
    console.error("signed view failed", link.collegeId, error.message);
    return new Response("Could not open the file from storage. Try again.", { status: 502 });
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health") return json({ ok: true });
    if (request.method === "GET" && pathname === "/files/view") return serveSignedFile(request, env);
    if (!authorized(request, env)) return json({ error: "Unauthorized." }, 401);
    try {
      return await route(request, env);
    } catch (error) {
      const clientError = /college_id|valid id|another institute|JSON|storageType|Shared Drive|\+91|role must|staff name|staff list/i.test(error.message);
      if (!clientError) console.error("accreditation request failed", pathname, error.message);
      return json({ error: error.message }, clientError ? 400 : 500);
    }
  },
};
