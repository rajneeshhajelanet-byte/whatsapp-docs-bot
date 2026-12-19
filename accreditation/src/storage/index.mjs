// StorageAdapter: the one interface the rest of the code uses for evidence files.
//
//   upload({ folder: string[], name, mimeType, bytes }) -> { fileId, path, externalUrl? }
//   getViewLink(fileRef, { origin, expiresInSeconds }) -> { url, expiresAt }   (short-lived, server-checked)
//   delete(fileRef)
//   read(fileRef) -> { body: ReadableStream|Uint8Array, contentType }          (used by the view proxy)
//
// fileRef = { id, college_id, storage_type, file_id, path, name, mime_type } (a row of the files table).
// Adding a storage type = adding one adapter here; callers never change.

import { createDriveAdapter } from "./drive.mjs";
import { createR2Adapter } from "./r2.mjs";
import { signedViewUrl } from "../links.mjs";

export const STORAGE_TYPES = ["r2", "google_drive"];

export function storageFor(env, config) {
  const type = config?.storage_type || "r2";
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
