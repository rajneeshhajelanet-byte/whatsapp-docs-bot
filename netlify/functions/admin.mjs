import crypto from "node:crypto";
import {
  createAdminSession,
  getAdminSession,
  getInstitutes,
  listInstituteDocs,
  saveInstituteDoc,
  saveInstitutes,
  deleteAdminSession,
  validInstituteCode,
} from "./lib/data.mjs";

const SESSION_COOKIE = "admin_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 250_000;
const MAX_TOTAL_BYTES = 1_000_000;
const MAX_FILES_PER_UPLOAD = 10;

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function cookieValue(request, name) {
  const cookieHeader = request.headers.get("cookie") || "";
  const item = cookieHeader.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : null;
}

function passwordMatches(input, configured) {
  if (typeof input !== "string" || input.length > 1024 || !configured) return false;
  const inputHash = crypto.createHash("sha256").update(input).digest();
  const configuredHash = crypto.createHash("sha256").update(configured).digest();
  return crypto.timingSafeEqual(inputHash, configuredHash);
}

async function readJsonRequest(request) {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    return null;
  }
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function isSafeFilename(name) {
  return typeof name === "string" &&
    name.length <= 100 &&
    /^[A-Za-z0-9][A-Za-z0-9._ -]*\.(md|txt)$/i.test(name) &&
    !name.includes("..");
}

async function authenticate(request) {
  const token = cookieValue(request, SESSION_COOKIE);
  return token && (await getAdminSession(token)) ? token : null;
}

export default async (request) => {
  const url = new URL(request.url);
  const action = url.searchParams.get("action");
  if (request.method !== "GET" && request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
  }
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) {
    return jsonResponse({ error: "Request origin not allowed" }, 403);
  }

  try {
    if (action === "login" && request.method === "POST") {
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      if (!process.env.ADMIN_PASSWORD) {
        return jsonResponse({ error: "ADMIN_PASSWORD is not configured" }, 503);
      }
      if (!passwordMatches(body.password, process.env.ADMIN_PASSWORD)) {
        return jsonResponse({ error: "Incorrect password" }, 401);
      }
      const token = crypto.randomBytes(32).toString("base64url");
      await createAdminSession(token, Date.now() + SESSION_TTL_MS);
      const secure = process.env.CONTEXT === "dev" || process.env.NETLIFY_DEV === "true"
        ? ""
        : "; Secure";
      return jsonResponse(
        { ok: true },
        200,
        {
          "Set-Cookie": `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
        },
      );
    }

    if (action === "logout" && request.method === "POST") {
      const token = await authenticate(request);
      if (token) await deleteAdminSession(token);
      return jsonResponse(
        { ok: true },
        200,
        { "Set-Cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` },
      );
    }

    if (!(await authenticate(request))) {
      return jsonResponse({ error: "Sign in to continue" }, 401);
    }

    if (action === "institutes" && request.method === "GET") {
      const institutes = await getInstitutes();
      const results = await Promise.all(Object.entries(institutes).map(async ([code, name]) => ({
        code,
        name,
        documents: (await listInstituteDocs(code)).map((doc) => doc.name),
      })));
      return jsonResponse({ institutes: results.sort((a, b) => a.code.localeCompare(b.code)) });
    }

    if (action === "institutes" && request.method === "POST") {
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      const code = typeof body?.code === "string" ? body.code.trim().toUpperCase() : "";
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!validInstituteCode(code)) {
        return jsonResponse({ error: "Use a 2–12 character code containing only letters and numbers." }, 400);
      }
      if (name.length < 2 || name.length > 100) {
        return jsonResponse({ error: "Institute name must be between 2 and 100 characters." }, 400);
      }
      const institutes = await getInstitutes();
      institutes[code] = name;
      await saveInstitutes(institutes);
      return jsonResponse({ code, name });
    }

    if (action === "documents" && request.method === "GET") {
      const code = (url.searchParams.get("code") || "").toUpperCase();
      if (!validInstituteCode(code)) return jsonResponse({ error: "Invalid institute code" }, 400);
      const institutes = await getInstitutes();
      if (!Object.hasOwn(institutes, code)) return jsonResponse({ error: "Institute not found" }, 404);
      return jsonResponse({ documents: (await listInstituteDocs(code)).map((doc) => doc.name) });
    }

    if (action === "documents" && request.method === "POST") {
      const body = await readJsonRequest(request);
      if (!body) return jsonResponse({ error: "Send a JSON request" }, 400);
      const code = typeof body?.code === "string" ? body.code.toUpperCase() : "";
      if (!validInstituteCode(code)) return jsonResponse({ error: "Invalid institute code" }, 400);
      const institutes = await getInstitutes();
      if (!Object.hasOwn(institutes, code)) return jsonResponse({ error: "Institute not found" }, 404);
      if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > MAX_FILES_PER_UPLOAD) {
        return jsonResponse({ error: `Choose between 1 and ${MAX_FILES_PER_UPLOAD} .md or .txt files.` }, 400);
      }

      let totalBytes = 0;
      const files = [];
      for (const file of body.files) {
        if (!isSafeFilename(file?.name) || typeof file.content !== "string") {
          return jsonResponse({ error: "Only plain-text .md and .txt files with safe filenames are allowed." }, 400);
        }
        const bytes = Buffer.byteLength(file.content, "utf8");
        totalBytes += bytes;
        if (bytes > MAX_FILE_BYTES || totalBytes > MAX_TOTAL_BYTES) {
          return jsonResponse({ error: "Each file must be at most 250 KB; total upload must be at most 1 MB." }, 413);
        }
        files.push({ name: file.name, content: file.content });
      }

      for (const file of files) await saveInstituteDoc(code, file.name, file.content);
      return jsonResponse({ saved: files.map((file) => file.name) });
    }

    return jsonResponse({ error: "Not found" }, 404);
  } catch (error) {
    console.error("Admin API error", error);
    return jsonResponse({ error: "The request could not be completed." }, 500);
  }
};

export const config = { path: "/admin-api" };
