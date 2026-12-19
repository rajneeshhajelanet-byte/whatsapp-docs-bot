// Short-lived view links: <worker>/files/view?c=<college>&f=<file row id>&e=<expiry>&s=<HMAC>.
// Netlify only asks for a link after checking the admin's login and institute; the link itself
// works for a few minutes and only for that one file of that one college.

async function hmac(env, message) {
  if (!env.FILE_LINK_SECRET) throw new Error("FILE_LINK_SECRET is not configured.");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.FILE_LINK_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function signedViewUrl(env, origin, fileRef, expiresInSeconds = 300) {
  const expiresAt = Math.floor(Date.now() / 1000) + Math.min(Math.max(30, expiresInSeconds), 900);
  const s = await hmac(env, `${fileRef.college_id}.${fileRef.id}.${expiresAt}`);
  const url = new URL("/files/view", origin);
  url.search = new URLSearchParams({ c: fileRef.college_id, f: fileRef.id, e: String(expiresAt), s }).toString();
  return { url: url.toString(), expiresAt: new Date(expiresAt * 1000).toISOString() };
}

/** { collegeId, fileId } when the link is authentic and unexpired, else null. */
export async function verifyViewUrl(env, url) {
  const c = url.searchParams.get("c") || "";
  const f = url.searchParams.get("f") || "";
  const e = Number(url.searchParams.get("e") || 0);
  const s = url.searchParams.get("s") || "";
  if (!c || !f || !e || !s || e < Math.floor(Date.now() / 1000)) return null;
  const expected = await hmac(env, `${c}.${f}.${e}`);
  if (expected.length !== s.length) return null;
  let diff = 0;
  for (let i = 0; i < s.length; i++) diff |= expected.charCodeAt(i) ^ s.charCodeAt(i);
  return diff === 0 ? { collegeId: c, fileId: f } : null;
}
