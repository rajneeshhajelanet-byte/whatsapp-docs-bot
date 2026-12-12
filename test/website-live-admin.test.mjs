import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createAdminSession, deleteAdminSession } from "../netlify/functions/lib/data.mjs";
import adminApi from "../netlify/functions/admin.mjs";

async function saveSources(token, role, body) {
  await createAdminSession(token, Date.now() + 60_000, { role, username: "test-admin" });
  return adminApi(new Request("http://localhost/admin-api?action=live-website-sources", {
    method: "POST",
    headers: {
      cookie: `admin_session=${encodeURIComponent(token)}`,
      "content-type": "application/json",
      origin: "http://localhost",
    },
    body: JSON.stringify(body),
  }));
}

async function saveDriveSource(token, role, body) {
  await createAdminSession(token, Date.now() + 60_000, { role, username: "test-admin" });
  return adminApi(new Request("http://localhost/admin-api?action=google-drive-source", {
    method: "POST",
    headers: {
      cookie: `admin_session=${encodeURIComponent(token)}`,
      "content-type": "application/json",
      origin: "http://localhost",
    },
    body: JSON.stringify(body),
  }));
}

test("live website settings are super-admin-only and reject private-address URLs", async () => {
  const scopedToken = crypto.randomBytes(24).toString("base64url");
  const adminToken = crypto.randomBytes(24).toString("base64url");
  try {
    const scopedResponse = await saveSources(scopedToken, "college_admin", {
      collegeCode: "DBIT",
      urls: ["https://www.dbit.in"],
      permissionConfirmed: true,
    });
    assert.equal(scopedResponse.status, 403);

    const invalidUrlResponse = await saveSources(adminToken, "super_admin", {
      collegeCode: "DBIT",
      urls: ["http://127.0.0.1"],
      permissionConfirmed: true,
    });
    assert.equal(invalidUrlResponse.status, 400);
    assert.match((await invalidUrlResponse.json()).error, /hostname|IP address/u);
  } finally {
    await deleteAdminSession(scopedToken);
    await deleteAdminSession(adminToken);
  }
});

test("Google Drive source mapping is super-admin-only and validates the folder and permission", async () => {
  const scopedToken = crypto.randomBytes(24).toString("base64url");
  const adminToken = crypto.randomBytes(24).toString("base64url");
  try {
    const scopedResponse = await saveDriveSource(scopedToken, "college_admin", {
      collegeCode: "DBIT",
      folder: "https://drive.google.com/drive/folders/1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO",
      permissionConfirmed: true,
    });
    assert.equal(scopedResponse.status, 403);

    const missingPermission = await saveDriveSource(adminToken, "super_admin", {
      collegeCode: "DBIT",
      folder: "1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO",
      permissionConfirmed: false,
    });
    assert.equal(missingPermission.status, 400);

    const invalidFolder = await saveDriveSource(adminToken, "super_admin", {
      collegeCode: "DBIT",
      folder: "https://example.com/not-a-drive-folder",
      permissionConfirmed: true,
    });
    assert.equal(invalidFolder.status, 400);
  } finally {
    await deleteAdminSession(scopedToken);
    await deleteAdminSession(adminToken);
  }
});
