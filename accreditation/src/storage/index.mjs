// StorageAdapter: the one interface the rest of the code uses for evidence files.
//
//   upload({ folder: string[], name, mimeType, bytes }) -> { fileId, path, externalUrl? }
//   getViewLink(fileRef, { origin, expiresInSeconds }) -> { url, expiresAt }   (short-lived, server-checked)
//   delete(fileRef)
//   read(fileRef) -> { body: ReadableStream|Uint8Array, contentType }          (used by the view proxy)
//
// fileRef = { id, college_id, storage_type, file_id, path, name, mime_type } (a row of the files table).
// Adding a storage type = adding one adapter here; callers never change.

import { createDriveAdapter, driveMode } from "./drive.mjs";
import { createR2Adapter } from "./r2.mjs";
import { signedViewUrl } from "../links.mjs";

export const STORAGE_TYPES = ["r2", "google_drive"];

/**
 * The storage a college really uses: its saved choice, except that "r2" (the default) falls back
 * to Google Drive when the account has no R2 bucket but a Drive login is configured.
 */
export function effectiveStorageType(env, config) {
  const type = config?.storage_type || "r2";
  return type === "r2" && !env.EVIDENCE_BUCKET && driveMode(env) ? "google_drive" : type;
}

export function storageFor(env, config) {
  const type = effectiveStorageType(env, config);
  const base = type === "google_drive"
    ? createDriveAdapter(env, config)
    : createR2Adapter(env, config);
  return {
    type,
    ...base,
    // Same link scheme for every backend: our Worker URL, HMAC-signed, valid for a few minutes.
    getViewLink: (fileRef, { origin, expiresInSeconds = 300 }) =>
      signedViewUrl(env, origin, fileRef, expiresInSeconds),
  };
}

export { evidenceFolder, safeFileName } from "./paths.mjs";
