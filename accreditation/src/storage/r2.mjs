// Private R2 bucket (default storage). The bucket has no public access; files are only served by
// this Worker through short-lived signed links, after Netlify has checked the login and institute.

import { safeFileName } from "./paths.mjs";

const NO_STORAGE = "No file storage is set up for this college yet. An admin must choose Google Drive under Evidence file storage.";

export function createR2Adapter(env) {
  const bucket = env.EVIDENCE_BUCKET;
  return {
    async upload({ collegeId, fileRowId, folder, name, mimeType, bytes }) {
      if (!bucket) throw new Error(NO_STORAGE);
      const key = [collegeId, ...folder, `${fileRowId}-${safeFileName(name)}`].join("/");
      const result = await bucket.put(key, bytes, {
        httpMetadata: { contentType: mimeType },
        customMetadata: { collegeId, fileRowId },
      });
      if (!result) throw new Error("R2 did not store the file.");
      return { fileId: key, path: folder.join("/") };
    },
    async read(ref) {
      if (!bucket) throw new Error(NO_STORAGE);
      const object = await bucket.get(ref.file_id);
      if (!object) throw new Error("File not found in storage.");
      return { body: object.body, contentType: ref.mime_type };
    },
    async delete(ref) {
      if (ref.file_id && bucket) await bucket.delete(ref.file_id);
    },
    async check() {
      return bucket ? { ok: true } : { ok: false, error: NO_STORAGE };
    },
  };
}
