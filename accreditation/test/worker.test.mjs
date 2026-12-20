import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import { createFakeD1 } from "../../site-rag/test/support/fake-env.mjs";
import worker from "../src/index.mjs";

const MIGRATION = new URL("../migrations/0001_init.sql", import.meta.url);
const TOKEN = "test-token-0123456789";
const ORIGIN = "https://accreditation.example.workers.dev";

function createFakeR2({ failPuts = false } = {}) {
  const objects = new Map();
  return {
    objects,
    async put(key, bytes, options) {
      if (failPuts) throw new Error("R2 is unavailable");
      objects.set(key, { bytes: new Uint8Array(bytes), options });
      return { key };
    },
    async get(key) {
      const object = objects.get(key);
      return object ? { body: new Blob([object.bytes]).stream() } : null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

export function makeDb() {
  const db = createFakeD1(MIGRATION);
  db.sqlite.exec(fs.readFileSync(new URL("../migrations/0002_staff_members.sql", import.meta.url), "utf8"));
  return db;
}

function makeEnv(overrides = {}) {
  return { DB: makeDb(), EVIDENCE_BUCKET: createFakeR2(), ACCREDITATION_TOKEN: TOKEN, FILE_LINK_SECRET: "link-secret", ...overrides };
}

const call = (env, path, { method = "GET", body, headers = {}, token = TOKEN } = {}) =>
  worker.fetch(new Request(`${ORIGIN}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !(body instanceof Uint8Array) ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
  }), env);

const meta = (value) => Buffer.from(JSON.stringify(value)).toString("base64");

function upload(env, { collegeId = "DBIT", id = "ev1", name = "photo.jpg", bytes = new Uint8Array([1, 2, 3, 4]), ...rest } = {}) {
  return call(env, "/files/upload", {
    method: "POST",
    body: bytes,
    headers: { "x-upload-meta": meta({ collegeId, id, name, mimeType: "image/jpeg", academicYear: "2026-2027", entityType: "events", recordTitle: "AI Workshop", recordId: "rec1", ...rest }) },
  });
}

test("rejects calls without the bearer token", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "/records?collegeId=DBIT", { token: "" })).status, 401);
  assert.equal((await call(env, "/records?collegeId=DBIT", { token: "wrong-token-012345678" })).status, 401);
  assert.equal((await call(env, "/health", { token: "" })).status, 200);
});

test("records are stored per college and never cross over", async () => {
  const env = makeEnv();
  const record = { id: "rec1", entityType: "events", academicYear: "2026-27", status: "pending", data: { title: "AI Workshop" } };
  assert.equal((await call(env, "/records/put", { method: "POST", body: { collegeId: "DBIT", record } })).status, 200);

  const mine = await (await call(env, "/records?collegeId=DBIT")).json();
  assert.equal(mine.records.length, 1);
  assert.equal(mine.records[0].collegeCode, "DBIT");
  const theirs = await (await call(env, "/records?collegeId=ABC")).json();
  assert.deepEqual(theirs.records, []);
  assert.equal((await (await call(env, "/records/one?collegeId=ABC&id=rec1")).json()).record, null);

  // Another college cannot overwrite the record by reusing its id.
  const hijack = await call(env, "/records/put", { method: "POST", body: { collegeId: "ABC", record: { ...record, data: { title: "x" } } } });
  assert.equal(hijack.status, 400);
  assert.equal((await (await call(env, "/records/one?collegeId=DBIT&id=rec1")).json()).record.data.title, "AI Workshop");

  // ABC deleting the id is a no-op for DBIT.
  await call(env, "/records/delete", { method: "POST", body: { collegeId: "ABC", id: "rec1" } });
  assert.ok((await (await call(env, "/records/one?collegeId=DBIT&id=rec1")).json()).record);

  assert.equal((await call(env, "/records?collegeId=dbit;--")).status, 400);
});

test("R2 upload stores bytes in the bucket and only a reference in D1", async () => {
  const env = makeEnv();
  const response = await upload(env);
  assert.equal(response.status, 201);
  const { file } = await response.json();
  assert.equal(file.uploadStatus, "uploaded");
  assert.equal(file.storageType, "r2");
  assert.equal(file.path, "NAAC Evidence/2026-27/events/AI Workshop");

  const [key] = [...env.EVIDENCE_BUCKET.objects.keys()];
  assert.equal(key, "DBIT/NAAC Evidence/2026-27/events/AI Workshop/ev1-photo.jpg");
  const row = env.DB.sqlite.prepare("SELECT * FROM files WHERE id = 'ev1'").get();
  assert.equal(row.file_id, key);
  assert.equal(row.size, 4);
  for (const value of Object.values(row)) assert.ok(!(value instanceof Uint8Array), "D1 must not hold file bytes");
});

test("failed upload is recorded as failed and returns 502, never 'uploaded'", async () => {
  const env = makeEnv({ EVIDENCE_BUCKET: createFakeR2({ failPuts: true }) });
  const response = await upload(env);
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.match(body.error, /unavailable/);
  assert.equal(body.file.uploadStatus, "failed");
  const { files } = await (await call(env, "/files?collegeId=DBIT&uploadStatus=failed")).json();
  assert.equal(files.length, 1);
  // A failed file cannot be opened.
  assert.equal((await call(env, "/files/link", { method: "POST", body: { collegeId: "DBIT", id: "ev1" } })).status, 404);
});

test("retrying a failed upload replaces the row; re-upload keeps a single stored copy", async () => {
  const env = makeEnv({ EVIDENCE_BUCKET: createFakeR2({ failPuts: true }) });
  await upload(env);
  env.EVIDENCE_BUCKET = createFakeR2();
  assert.equal((await upload(env)).status, 201);
  assert.equal((await upload(env, { name: "photo-2.jpg" })).status, 201);
  assert.deepEqual([...env.EVIDENCE_BUCKET.objects.keys()], ["DBIT/NAAC Evidence/2026-27/events/AI Workshop/ev1-photo-2.jpg"]);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get().n, 1);
});

test("signed view links work for a few minutes, for one file of one college", async () => {
  const env = makeEnv();
  await upload(env);
  const link = await (await call(env, "/files/link", { method: "POST", body: { collegeId: "DBIT", id: "ev1", expiresInSeconds: 120 } })).json();
  assert.ok(link.url.startsWith(`${ORIGIN}/files/view?`));
  const expiresIn = (Date.parse(link.expiresAt) - Date.now()) / 1000;
  assert.ok(expiresIn > 100 && expiresIn <= 121, `expires in ${expiresIn}s`);

  const view = await worker.fetch(new Request(link.url), env);
  assert.equal(view.status, 200);
  assert.deepEqual(new Uint8Array(await view.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
  assert.equal(view.headers.get("cache-control"), "private, no-store");

  // Tampering with the college, file or expiry breaks the signature.
  for (const [param, value] of [["c", "ABC"], ["f", "ev2"], ["e", String(Math.floor(Date.now() / 1000) + 800)]]) {
    const tampered = new URL(link.url);
    tampered.searchParams.set(param, value);
    assert.equal((await worker.fetch(new Request(tampered), env)).status, 403, `tampered ${param}`);
  }

  // Expired.
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60 * 1000;
  try {
    assert.equal((await worker.fetch(new Request(link.url), env)).status, 403);
  } finally {
    Date.now = realNow;
  }

  // Links are capped at 15 minutes even if asked for longer.
  const long = await (await call(env, "/files/link", { method: "POST", body: { collegeId: "DBIT", id: "ev1", expiresInSeconds: 86400 } })).json();
  assert.ok(Date.parse(long.expiresAt) - Date.now() <= 900_000);
});

test("another college cannot list, link, read or delete a file", async () => {
  const env = makeEnv();
  await upload(env);
  assert.deepEqual((await (await call(env, "/files?collegeId=ABC")).json()).files, []);
  assert.equal((await call(env, "/files/link", { method: "POST", body: { collegeId: "ABC", id: "ev1" } })).status, 404);
  assert.equal((await call(env, "/files/bytes?collegeId=ABC&id=ev1")).status, 404);
  await call(env, "/files/delete", { method: "POST", body: { collegeId: "ABC", id: "ev1" } });
  assert.equal(env.EVIDENCE_BUCKET.objects.size, 1);
  // ABC re-using the id cannot take over DBIT's file row.
  const takeover = await upload(env, { collegeId: "ABC" });
  assert.equal(takeover.status, 400);
  assert.deepEqual([...env.EVIDENCE_BUCKET.objects.keys()].filter((k) => k.startsWith("ABC/")), [], "nothing stored for ABC");
  assert.equal(env.DB.sqlite.prepare("SELECT college_id FROM files WHERE id = 'ev1'").get().college_id, "DBIT");
});

test("non-image files download instead of rendering on the Worker origin", async () => {
  const env = makeEnv();
  await call(env, "/files/upload", {
    method: "POST",
    body: new TextEncoder().encode("<script>alert(1)</script>"),
    headers: { "x-upload-meta": meta({ collegeId: "DBIT", id: "ev9", name: "x.html", mimeType: "text/html", academicYear: "2026-27", entityType: "events", recordTitle: "t" }) },
  });
  const link = await (await call(env, "/files/link", { method: "POST", body: { collegeId: "DBIT", id: "ev9" } })).json();
  const view = await worker.fetch(new Request(link.url), env);
  assert.equal(view.headers.get("content-type"), "application/octet-stream");
  assert.match(view.headers.get("content-disposition"), /^attachment/);
});

test("delete removes the stored object and the reference", async () => {
  const env = makeEnv();
  await upload(env);
  await call(env, "/files/delete", { method: "POST", body: { collegeId: "DBIT", id: "ev1" } });
  assert.equal(env.EVIDENCE_BUCKET.objects.size, 0);
  assert.equal((await (await call(env, "/files/one?collegeId=DBIT&id=ev1")).json()).file, null);
});

test("storage config defaults to R2 and validates Google Drive settings", async () => {
  const env = makeEnv();
  assert.equal((await (await call(env, "/storage?collegeId=DBIT")).json()).storageType, "r2");
  const noKey = await call(env, "/storage", { method: "POST", body: { collegeId: "DBIT", storageType: "google_drive", sharedDriveId: "0AbCdEfGhIjKlUk9PVA" } });
  assert.equal(noKey.status, 400);
  assert.match((await noKey.json()).error, /service account/);
  const badId = await call(env, "/storage", { method: "POST", body: { collegeId: "DBIT", storageType: "google_drive", sharedDriveId: "x" } });
  assert.equal(badId.status, 400);
  assert.equal((await call(env, "/storage", { method: "POST", body: { collegeId: "DBIT", storageType: "s3" } })).status, 400);
  const test = await (await call(env, "/storage/test", { method: "POST", body: { collegeId: "DBIT" } })).json();
  assert.equal(test.ok, true);
  assert.equal(env.EVIDENCE_BUCKET.objects.size, 0, "test file is cleaned up");
});

function fakeDrive({ personal = false } = {}) {
  const folders = [];
  const files = new Map();
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = init.method || "GET";
    calls.push(`${method} ${url.pathname}`);
    const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "oauth2.googleapis.com" && personal) {
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "1//refresh-token");
      return ok({ access_token: "drive-token", expires_in: 3600 });
    }
    if (url.hostname === "oauth2.googleapis.com") {
      const assertion = new URLSearchParams(String(init.body)).get("assertion");
      assert.equal(assertion.split(".").length, 3, "JWT assertion");
      return ok({ access_token: "drive-token", expires_in: 3600 });
    }
    assert.equal(init.headers.Authorization, "Bearer drive-token");
    if (url.pathname === "/drive/v3/about") return ok({ user: { emailAddress: "demo@gmail.com" } });
    if (url.pathname === "/drive/v3/files" && method === "GET") {
      const q = url.searchParams.get("q");
      const [, name, parent] = q.match(/^name = '(.+)' and '(.+)' in parents/);
      if (personal) {
        assert.equal(url.searchParams.get("driveId"), null, "My Drive search has no Shared Drive id");
        return ok({ files: folders.filter((f) => f.name === name && f.parent === parent) });
      }
      if (url.searchParams.get("driveId") !== "0AbCdEfGhIjKlUk9PVA") return new Response("{}", { status: 404 });
      assert.equal(url.searchParams.get("supportsAllDrives"), "true");
      return ok({ files: folders.filter((f) => f.name === name && f.parent === parent) });
    }
    if (url.pathname === "/drive/v3/files" && method === "POST") {
      const body = JSON.parse(init.body);
      const folder = { id: `folder${folders.length + 1}`, name: body.name, parent: body.parents[0] };
      folders.push(folder);
      return ok({ id: folder.id });
    }
    if (url.pathname === "/upload/drive/v3/files") {
      const id = `file${files.size + 1}`;
      const text = Buffer.from(init.body).toString("latin1");
      files.set(id, JSON.parse(text.match(/\r\n\r\n(\{.*?\})\r\n/)[1]));
      return ok({ id, webViewLink: `https://drive.google.com/file/d/${id}/view` });
    }
    const fileMatch = url.pathname.match(/^\/drive\/v3\/files\/(.+)$/);
    if (fileMatch && method === "GET" && url.searchParams.get("alt") === "media") {
      return new Response(new Uint8Array([9, 8, 7]), { status: 200 });
    }
    if (fileMatch && method === "PATCH") {
      files.get(fileMatch[1]).trashed = true;
      return ok({});
    }
    if (url.pathname.startsWith("/drive/v3/drives/")) {
      return url.pathname.endsWith("/0AbCdEfGhIjKlUk9PVA") ? ok({ id: "0AbCdEfGhIjKlUk9PVA" }) : new Response("{}", { status: 404 });
    }
    throw new Error(`unexpected Drive call ${method} ${url}`);
  };
  return { folders, files, calls, fetchImpl };
}

test("Google Shared Drive: folders are created once, file is uploaded, viewed and trashed", async (t) => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = makeEnv({
    GDRIVE_SERVICE_ACCOUNT: JSON.stringify({
      client_email: "naac-evidence@project.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    }),
  });
  const drive = fakeDrive();
  const realFetch = globalThis.fetch;
  globalThis.fetch = drive.fetchImpl;
  t.after(() => { globalThis.fetch = realFetch; });

  const info = await (await call(env, "/storage/info")).json();
  assert.equal(info.serviceAccountEmail, "naac-evidence@project.iam.gserviceaccount.com");
  const saved = await call(env, "/storage", { method: "POST", body: { collegeId: "DBIT", storageType: "google_drive", sharedDriveId: "0AbCdEfGhIjKlUk9PVA" } });
  assert.equal(saved.status, 200);

  const first = await (await upload(env)).json();
  assert.equal(first.file.storageType, "google_drive");
  assert.equal(first.file.externalUrl, "https://drive.google.com/file/d/file1/view");
  assert.deepEqual(drive.folders.map((f) => `${f.parent}>${f.name}`), [
    "0AbCdEfGhIjKlUk9PVA>NAAC Evidence", "folder1>2026-27", "folder2>events", "folder3>AI Workshop",
  ]);
  await upload(env, { id: "ev2", name: "second.jpg" });
  assert.equal(drive.folders.length, 4, "existing folders are reused");
  assert.equal(drive.files.get("file2").parents[0], "folder4");
  assert.equal(env.EVIDENCE_BUCKET.objects.size, 0, "nothing goes to R2 when Drive is chosen");

  const link = await (await call(env, "/files/link", { method: "POST", body: { collegeId: "DBIT", id: "ev1" } })).json();
  const view = await worker.fetch(new Request(link.url), env);
  assert.deepEqual(new Uint8Array(await view.arrayBuffer()), new Uint8Array([9, 8, 7]));

  await call(env, "/files/delete", { method: "POST", body: { collegeId: "DBIT", id: "ev1" } });
  assert.equal(drive.files.get("file1").trashed, true);

  // A wrong Shared Drive id gives a clear, actionable error.
  await call(env, "/storage", { method: "POST", body: { collegeId: "ABC", storageType: "google_drive", sharedDriveId: "0WrongDriveId123" } });
  const failed = await upload(env, { collegeId: "ABC", id: "ev3" });
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /Shared Drive|not found|permission/i);
});

test("personal Google Drive (free Gmail, no R2): files go to My Drive/NAAC Evidence/<COLLEGE>/... by default", async (t) => {
  const env = makeEnv({
    EVIDENCE_BUCKET: undefined,
    GDRIVE_OAUTH_CLIENT_ID: "client.apps.googleusercontent.com",
    GDRIVE_OAUTH_CLIENT_SECRET: "client-secret",
    GDRIVE_OAUTH_REFRESH_TOKEN: "1//refresh-token",
  });
  const drive = fakeDrive({ personal: true });
  const realFetch = globalThis.fetch;
  globalThis.fetch = drive.fetchImpl;
  t.after(() => { globalThis.fetch = realFetch; });

  const info = await (await call(env, "/storage/info")).json();
  assert.equal(info.driveMode, "personal");
  assert.equal(info.r2Available, false);
  // Nothing configured for the college: with no R2 bucket, Google Drive is used automatically.
  const config = await (await call(env, "/storage?collegeId=DBIT")).json();
  assert.equal(config.storageType, "google_drive");
  assert.equal((await call(env, "/storage", { method: "POST", body: { collegeId: "DBIT", storageType: "r2" } })).status, 400);
  assert.equal((await call(env, "/storage", { method: "POST", body: { collegeId: "DBIT", storageType: "google_drive" } })).status, 200,
    "no Shared Drive id is needed in personal mode");

  const first = await (await upload(env)).json();
  assert.equal(first.file.storageType, "google_drive");
  assert.deepEqual(drive.folders.map((f) => `${f.parent}>${f.name}`), [
    "root>NAAC Evidence", "folder1>DBIT", "folder2>2026-27", "folder3>events", "folder4>AI Workshop",
  ]);
  await upload(env, { collegeId: "ABC", id: "ev2", name: "abc.jpg" });
  assert.ok(drive.folders.some((f) => f.parent === "folder1" && f.name === "ABC"), "each college gets its own folder");
  assert.equal(drive.folders.filter((f) => f.name === "NAAC Evidence").length, 1, "the root folder is reused");

  const link = await (await call(env, "/files/link", { method: "POST", body: { collegeId: "DBIT", id: "ev1" } })).json();
  const view = await worker.fetch(new Request(link.url), env);
  assert.deepEqual(new Uint8Array(await view.arrayBuffer()), new Uint8Array([9, 8, 7]));

  const tested = await (await call(env, "/storage/test", { method: "POST", body: { collegeId: "DBIT" } })).json();
  assert.equal(tested.ok, true);
  assert.match(tested.path, /^NAAC Evidence\/DBIT\//);
});

test("no R2 and no Drive login: uploads fail clearly and are never reported as saved", async () => {
  const env = makeEnv({ EVIDENCE_BUCKET: undefined });
  const response = await upload(env);
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /No file storage is set up/);
});

test("staff_members: +91 numbers only, scoped per institute, active lookup by phone", async () => {
  const env = makeEnv();
  const put = (collegeId, member) => call(env, "/staff/put", { method: "POST", body: { collegeId, member } });
  assert.equal((await put("DBIT", { id: "s1", name: "Asha", phone: "9876543210", role: "staff", addedBy: "admin" })).status, 400);
  assert.equal((await put("DBIT", { id: "s1", name: "Asha", phone: "+919876543210", role: "admin", addedBy: "admin" })).status, 400);
  assert.equal((await put("DBIT", { id: "s1", name: "Asha", phone: "+919876543210", role: "staff", addedBy: "admin" })).status, 200);
  assert.equal((await put("DBIT", { id: "s2", name: "Dup", phone: "+919876543210", role: "staff", addedBy: "admin" })).status, 400);
  // Another institute cannot take over the row by reusing the id.
  assert.equal((await put("ABC", { id: "s1", name: "X", phone: "+919800000000", role: "naac_coordinator", addedBy: "x" })).status, 400);
  assert.deepEqual((await (await call(env, "/staff?collegeId=ABC")).json()).members, []);

  let found = (await (await call(env, "/staff/by-phone?phone=%2B919876543210")).json()).members;
  assert.equal(found.length, 1);
  assert.equal(found[0].instituteId, "DBIT");
  await put("DBIT", { id: "s1", name: "Asha", phone: "+919876543210", role: "staff", active: false, addedBy: "admin" });
  found = (await (await call(env, "/staff/by-phone?phone=%2B919876543210")).json()).members;
  assert.deepEqual(found, [], "deactivated numbers are not returned");
  await call(env, "/staff/delete", { method: "POST", body: { collegeId: "DBIT", id: "s1" } });
  assert.deepEqual((await (await call(env, "/staff?collegeId=DBIT")).json()).members, []);
});
