// Client for the accreditation Cloudflare Worker (records in D1, evidence files in the college's
// Google Shared Drive or private R2). Netlify checks the admin login and institute first; the
// Worker trusts this server via ACCREDITATION_TOKEN and serves files only via short-lived links.

const TIMEOUT_MS = 30_000;

export function accreditationRemoteConfigured() {
  return Boolean(process.env.ACCREDITATION_URL && process.env.ACCREDITATION_TOKEN);
}

function endpoint(path, query) {
  const url = new URL(path.replace(/^\//, ""), process.env.ACCREDITATION_URL.replace(/\/?$/, "/"));
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  return url;
}

const authHeaders = () => ({ Authorization: `Bearer ${process.env.ACCREDITATION_TOKEN}` });

export async function remoteCall(path, { method = "GET", query, body } = {}) {
  if (!accreditationRemoteConfigured()) throw new Error("Accreditation storage is not configured.");
  const response = await fetch(endpoint(path, query), {
    method,
    headers: { ...authHeaders(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Accreditation storage request failed (${response.status}).`);
  return data;
}

/**
 * Upload evidence bytes. Never throws for storage failures: returns { ok:false, error, file } so
 * the caller can tell the user and offer Retry (the Worker records the failed attempt).
 */
export async function remoteUpload(meta, bytes) {
  if (!accreditationRemoteConfigured()) throw new Error("Accreditation storage is not configured.");
  let response;
  try {
    response = await fetch(endpoint("files/upload"), {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/octet-stream",
        "x-upload-meta": Buffer.from(JSON.stringify(meta)).toString("base64"),
      },
      body: bytes,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    return { ok: false, error: `Could not reach file storage (${error.message}).`, file: null };
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 201 && data.file?.uploadStatus === "uploaded") return { ok: true, file: data.file };
  return { ok: false, error: data.error || `File storage failed (${response.status}).`, file: data.file || null };
}

export async function remoteBytes(collegeId, id) {
  const response = await fetch(endpoint("files/bytes", { collegeId, id }), {
    headers: authHeaders(),
    signal: AbortSignal.timeout(60_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Could not read the file from storage (${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}
